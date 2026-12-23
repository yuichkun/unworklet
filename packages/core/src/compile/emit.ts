/**
 * WASM emission stage of the compile pipeline (= plan Q-F no-argument `process`
 * plus fixed-region WASM exports; one of the per-stage internal modules of plan
 * Q-D).
 *
 * Dynamically imports binaryen (= `09-repo-structure.md` §2.4 invariant: it is
 * not included in the static-path consumer's production runtime bundle) and
 * lowers AST → binaryen IR. Output = WASM binary (= Uint8Array).
 *
 * The WASM linear memory pre-allocates `layout.totalBytes` rounded up to 64 KB
 * pages, with min == max (= permanently rules out `memory.grow`,
 * `00-foundations.md` §5.1 invariant). Exports = `process` (= no arguments,
 * Q-F) + `memory` (= the host marshals I/O at fixed offsets).
 *
 * forSample advances by its declared stride in a bounded loop. Each nesting
 * depth has a stable counter; expression scratch follows lexical lifetimes.
 */

import type { AstNode, CapturedGraph } from "./ast.ts";
import { everyNResetWords, layoutRenderQuantum, type Layout } from "./layout.ts";
import { remainderFunction } from "./emit-remainder.ts";
import { formatVerifyViolations, verifyRealtimeSafe } from "./verify.ts";
import type { BufferElementType, ScalarType } from "../types.ts";

export type BinaryenAPI = (typeof import("binaryen"))["default"];
export type BinaryenModule = InstanceType<BinaryenAPI["Module"]>;

const BYTES_PER_F32 = 4;
const BYTES_PER_F64 = 8;
const BYTES_PER_I32 = 4;
const BYTES_PER_I64 = 8;
const PAGE_BYTES = 65536;

/** Bytes between consecutive channels of one audio port: one call's samples. */
function channelStrideBytes(layout: Layout): number {
  return layoutRenderQuantum(layout) * BYTES_PER_F32;
}
type ProcessLocals = {
  types: number[];
  loops: Map<number, number>;
  free: Map<number, number[]>;
  scopes: number[][];
  inputSlot?: number;
  // Set while one top-level value is emitted: the locals that hold the values
  // it reads more than once (see `emitValue`).
  shared?: Map<AstNode, number>;
};

// Parent scopes reserve scratch across their operands and handler bodies.
// Completed operands leave results on the WASM stack, so siblings can reuse
// their scratch. These scopes exist only while compiling, never in the DSP.
const processLocals = new WeakMap<BinaryenModule, ProcessLocals>();

function localsFor(mod: BinaryenModule): ProcessLocals {
  let locals = processLocals.get(mod);
  if (locals === undefined) {
    locals = { types: [], loops: new Map(), free: new Map(), scopes: [] };
    processLocals.set(mod, locals);
  }
  return locals;
}

function withLocalScope<T>(mod: BinaryenModule, emitBody: () => T): T {
  const locals = localsFor(mod);
  const scope: number[] = [];
  locals.scopes.push(scope);
  try {
    return emitBody();
  } finally {
    locals.scopes.pop();
    for (const index of scope) {
      const type = locals.types[index]!;
      const free = locals.free.get(type) ?? [];
      free.push(index);
      locals.free.set(type, free);
    }
  }
}

function allocateLocal(mod: BinaryenModule, type: number): number {
  const locals = localsFor(mod);
  const index = locals.free.get(type)?.pop() ?? locals.types.push(type) - 1;
  locals.scopes[locals.scopes.length - 1]!.push(index);
  return index;
}

function loopCounterLocal(mod: BinaryenModule, binaryen: BinaryenAPI, depth: number): number {
  const loops = localsFor(mod).loops;
  let local = loops.get(depth);
  if (local === undefined) {
    local = localsFor(mod).types.push(binaryen.i32) - 1;
    loops.set(depth, local);
  }
  return local;
}

/**
 * The polynomial-approximation math primitives (= sin / cos / tan / tanh / exp /
 * log / pow, Q17) are emitted as shared private WASM functions (= `(f32) -> f32`,
 * `(f32, f32) -> f32` for pow, not exported), and the call sites reference them
 * via `call`. Each function has its own locals, so they do not interfere with
 * `process`'s temporaries. Only the kinds actually used in the graph are added
 * (= `collectUsedMathKinds`).
 */
const MATH_FN_PREFIX = "$unworklet_";

/**
 * Subnormal flush threshold (= Q21, `04-worklet-runtime.md` §6).
 * `state.f32` / `state.f64`'s `.store(v)` flushes `|v| < 1e-30` to 0 to
 * eliminate the CPU spike on the IIR feedback path. The threshold 1e-30 is a
 * simple boundary that covers the IEEE 754 binary32 subnormal range
 * (≈ 1.18e-38 and below); the tail of the normal range is flushed too, but it is
 * inaudible as audio output = a single-value fix.
 */
const SUBNORMAL_THRESHOLD = 1e-30;

/**
 * `emit` options (= added in sub-phase 7.3). Const-folds sampleRate, as a
 * build-time constant, into the publish scheduler's threshold =
 * `Math.round(sampleRate / rateFps)`. default = 48000 (= matches the existing
 * fixture / host default).
 */
export type EmitOptions = {
  sampleRate?: number;
};

const DEFAULT_EMIT_SAMPLE_RATE = 48000;

/**
 * Name of the exported mutable i32 global counting output samples the
 * non-finite scrub replaced with 0 (see `audioOutWrite`). A global, not a
 * linear-memory word: it adds no layout region, so no processor's memory map
 * or state addressing shifts underneath the diagnostic.
 */
const SCRUB_GLOBAL = "scrubbedSamples";

/**
 * Count of outbound sysex messages the emit path refused because the requested
 * length does not fit the destination chunk (or its source buffer). Shipping
 * the prefix that fits would deliver a sysex without its 0xF7 terminator — a
 * different message as far as the receiving device is concerned — so the
 * message is dropped whole, and this makes the loss readable instead of silent.
 */
const SYSEX_DROP_GLOBAL = "droppedSysexMessages";

/**
 * Little-endian byte encoding of a `state.<type>(initial)` value, sized to the
 * slot's element width. `bool` is held as i32 (0/1). Used to seed state slots
 * via active data segments at WASM instantiation (= declaration defaults).
 */
function encodeStateInitial(type: ScalarType, value: number | bigint | boolean): Uint8Array {
  const buf = new ArrayBuffer(8);
  const dv = new DataView(buf);
  switch (type) {
    case "f32":
      dv.setFloat32(0, Number(value), true);
      return new Uint8Array(buf.slice(0, BYTES_PER_F32));
    case "f64":
      dv.setFloat64(0, Number(value), true);
      return new Uint8Array(buf.slice(0, BYTES_PER_F64));
    case "i32":
      dv.setInt32(0, Number(value) | 0, true);
      return new Uint8Array(buf.slice(0, BYTES_PER_I32));
    case "i64":
      dv.setBigInt64(0, BigInt(value as bigint), true);
      return new Uint8Array(buf.slice(0, BYTES_PER_I64));
    case "bool":
      dv.setInt32(0, value ? 1 : 0, true);
      return new Uint8Array(buf.slice(0, BYTES_PER_I32));
  }
}

/**
 * xorshift32's pathological zero-state (state = 0 → xorshifts stay 0 forever)
 * requires substituting `seed === 0` with a non-zero sentinel. `0x9E3779B9` is
 * the 32-bit golden-ratio hash constant (`2^32 / phi`), commonly used as a
 * default seed in PRNG / hashing literature (Knuth). Applied at initialization
 * only; `noise-source-next.ts` emits raw xorshift on the slot.
 */
const NOISE_ZERO_SEED_SENTINEL = 0x9e3779b9;

/**
 * Effective initial value written into a `noiseSource(...)` slot at
 * instantiation. Falls back to the sentinel constant only when the declared
 * seed truncates to zero.
 */
function noiseSourceInitialWord(seed: number): number {
  const truncated = seed | 0;
  return truncated === 0 ? NOISE_ZERO_SEED_SENTINEL : truncated;
}

/**
 * Active data segments that seed every `state.<type>` slot with its declared
 * `initial` value, and every `noiseSource(...)` slot with its effective seed
 * at WASM instantiation (= declaration defaults; restore / migration
 * overwrites state later; noise sources have no restore yet). Zero-valued
 * initials for state are skipped — linear memory is already zero — but noise
 * seeds are always emitted because the sentinel-substituted value is never
 * zero. Both the online worklet and the offline driver instantiate the same
 * binary, so init is consistent across runtimes.
 */
function stateInitSegments(
  graph: CapturedGraph,
  layout: Layout,
  mod: BinaryenModule,
): { offset: number; data: Uint8Array }[] {
  const segments: { offset: number; data: Uint8Array }[] = [];
  for (const decl of graph.declarations) {
    if (decl.kind === "state") {
      const isZero = decl.type === "i64" ? decl.initial === 0n : Number(decl.initial) === 0;
      if (isZero) continue;
      const offset = layout.regions.states.slots[decl.name];
      /* v8 ignore next 2 — the state slot is always pushed by layout = unreachable */
      if (offset === undefined) throw new Error(`unknown state slot: ${decl.name}`);
      segments.push({
        offset: mod.i32.const(offset),
        data: encodeStateInitial(decl.type, decl.initial),
      });
    } else if (decl.kind === "noiseSource") {
      const offset = layout.regions.noiseSources?.slots[decl.name];
      /* v8 ignore next 2 — declaring a noiseSource always allocates the region + slot */
      if (offset === undefined) throw new Error(`unknown noise source slot: ${decl.name}`);
      const word = noiseSourceInitialWord(decl.seed);
      const data = new Uint8Array(4);
      new DataView(data.buffer).setInt32(0, word, true);
      segments.push({
        offset: mod.i32.const(offset),
        data,
      });
    }
  }
  return segments;
}

/** Map a value type to its binaryen type (`bool` is held as i32). */
function binaryenTypeOf(type: ScalarType | "f32x4", binaryen: BinaryenAPI): number {
  switch (type) {
    case "f32x4":
      return binaryen.v128;
    case "f32":
      return binaryen.f32;
    case "f64":
      return binaryen.f64;
    case "i64":
      return binaryen.i64;
    case "i32":
    case "bool":
      return binaryen.i32;
  }
}

/**
 * Collect the temp-local binaryen types declared by `captureTemp` (= issue #8),
 * indexed by `tempId`. Walks statement containers only — `tempAssign` nodes are
 * always recorded at statement level (the read is captured before its enclosing
 * statement), never nested inside an expression operand, so a shallow walk over
 * the statement-bearing kinds is exhaustive.
 */
function collectTempLocals(graph: CapturedGraph, binaryen: BinaryenAPI): number[] {
  const byId = new Map<number, ScalarType | "f32x4">();
  const walk = (stmts: readonly AstNode[]): void => {
    for (const s of stmts) {
      if (s.kind === "tempAssign") {
        byId.set(s.tempId, s.valueType);
      } else if (
        s.kind === "forSample" ||
        s.kind === "forIndex" ||
        s.kind === "everyNSamples" ||
        s.kind === "messageOnReceive" ||
        s.kind === "midiOnEvent"
      ) {
        walk(s.body);
      }
    }
  };
  walk(graph.statements);
  const maxId = byId.size > 0 ? Math.max(...byId.keys()) : -1;
  const locals: number[] = [];
  for (let id = 0; id <= maxId; id++) {
    locals.push(binaryenTypeOf(byId.get(id) ?? "i32", binaryen));
  }
  return locals;
}

export async function emit(
  graph: CapturedGraph,
  layout: Layout,
  options: EmitOptions = {},
): Promise<Uint8Array> {
  return emitWith((await import("binaryen")).default, graph, layout, options);
}

/**
 * `emit` with a binaryen the caller already loaded. A bundled Web Worker imports
 * binaryen statically and passes it here: a bundler's dynamic-import helper may
 * assume a document, which a worker does not have.
 */
export function emitWith(
  binaryen: BinaryenAPI,
  graph: CapturedGraph,
  layout: Layout,
  options: EmitOptions = {},
): Uint8Array {
  const sampleRate = options.sampleRate ?? DEFAULT_EMIT_SAMPLE_RATE;
  const mod = new binaryen.Module();
  // buffer.copyFrom = memory.copy (= bulk-memory, Q31-c), SIMD = f32x4 (= §7).
  // Added on top of the default features (MVP) so that emitBinary can emit the opcodes.
  mod.setFeatures(mod.getFeatures() | binaryen.Features.BulkMemory | binaryen.Features.SIMD128);

  const pages = Math.max(1, Math.ceil(layout.totalBytes / PAGE_BYTES));
  // Active data segments seed `state.<type>` slots with their declared initial
  // values at instantiation (= declaration defaults; restore overwrites later).
  mod.setMemory(pages, pages, "memory", stateInitSegments(graph, layout, mod));

  // Add the polynomial-approximation math primitives (= sin etc., Q17) as shared
  // private functions. Only the kinds used in the graph are emitted.
  addMathFunctions(collectUsedMathKinds(graph), mod, binaryen);

  // Q38-b rule: every onReceive handler drains before the per-block top /
  // forSample. The emit order does not follow source order = the framework
  // reorders by "collect the messageOnReceive nodes and emit them first, then
  // emit the other statements" (= docs `01-dsl.md` §4.2 + §1). Multiple
  // onReceive registrations for the same message are merged into one drain loop,
  // and at each slot all registration bodies fire back-to-back in registration
  // order (= Q38-c).
  // Capture IDs retain stable locals independent of emission order.
  const locals: ProcessLocals = {
    types: collectTempLocals(graph, binaryen),
    loops: new Map(),
    free: new Map(),
    scopes: [],
  };
  processLocals.set(mod, locals);

  const onReceiveByMessage = new Map<string, AstNode[]>();
  // MIDI inbound handlers grouped per port (= Q38-b: drain before per-block /
  // forSample, registration order Q38-c). One drain loop per port dispatches by
  // status byte across all registered event-type handlers.
  const midiHandlersByPort = new Map<string, Array<AstNode & { kind: "midiOnEvent" }>>();
  const otherStmts: AstNode[] = [];
  for (const s of graph.statements) {
    if (s.kind === "messageOnReceive") {
      const merged = onReceiveByMessage.get(s.name) ?? [];
      merged.push(...s.body);
      onReceiveByMessage.set(s.name, merged);
    } else if (s.kind === "midiOnEvent") {
      const list = midiHandlersByPort.get(s.port) ?? [];
      list.push(s);
      midiHandlersByPort.set(s.port, list);
    } else {
      otherStmts.push(s);
    }
  }
  const onReceiveEmits = [...onReceiveByMessage.entries()].map(([name, body]) =>
    withLocalScope(mod, () =>
      emitMessageOnReceive({ kind: "messageOnReceive", name, body }, layout, mod, binaryen),
    ),
  );
  const midiDrainEmits = [...midiHandlersByPort.entries()].map(([port, handlers]) =>
    withLocalScope(mod, () => emitMidiInputDrain(port, handlers, layout, mod, binaryen)),
  );
  const otherEmits = otherStmts.map((s) => emitStatement(s, layout, mod, binaryen));
  const schedulerBlocks = withLocalScope(mod, () =>
    emitPublishScheduler(graph, layout, sampleRate, mod, binaryen),
  );
  // A native AudioWorkletProcessor's outputs start every call zeroed, so a
  // sample the program skips this quantum is silence, not the last value
  // written there.
  const clearOutputs = graph.declarations.flatMap((d) =>
    d.kind === "audioOutput"
      ? [
          mod.memory.fill(
            mod.i32.const(layout.regions.ioScratch.outputs[d.name]!),
            mod.i32.const(0),
            mod.i32.const(d.channels * channelStrideBytes(layout)),
          ),
        ]
      : [],
  );
  const body = mod.block(null, [
    ...clearOutputs,
    ...onReceiveEmits,
    ...midiDrainEmits,
    ...otherEmits,
    ...schedulerBlocks,
  ]);

  mod.addFunction("process", binaryen.none, binaryen.none, locals.types, body);
  mod.addFunctionExport("process", "process");
  mod.addGlobal(SCRUB_GLOBAL, binaryen.i32, true, mod.i32.const(0));
  mod.addGlobalExport(SCRUB_GLOBAL, SCRUB_GLOBAL);
  mod.addGlobal(SYSEX_DROP_GLOBAL, binaryen.i32, true, mod.i32.const(0));
  mod.addGlobalExport(SYSEX_DROP_GLOBAL, SYSEX_DROP_GLOBAL);

  // Layer A: prove the emitted audio path is realtime-safe by construction
  // (allocation-free, no unbounded loop, no deliberate trap) before it can ever
  // become bytes. A violation fails compile() rather than shipping a binary that
  // could glitch or latch silence on the audio thread.
  const violations = verifyRealtimeSafe(mod, binaryen);
  if (violations.length > 0) {
    mod.dispose();
    throw new Error(formatVerifyViolations(violations));
  }

  const wasm = mod.emitBinary();
  mod.dispose();
  return wasm;
}

/**
 * A counted loop: `counter` runs 0, step, 2·step, … while it is below `bound`
 * (`forSample`: the render quantum and the stride; `forIndex`: the count and 1).
 * Each nesting depth owns its counter local, read by `loopCounter` nodes.
 */
function emitCountedLoop(
  depth: number,
  bound: number,
  step: number,
  bodyNodes: readonly AstNode[],
  layout: Layout,
  mod: BinaryenModule,
  binaryen: BinaryenAPI,
): number {
  const counterLocal = loopCounterLocal(mod, binaryen, depth);
  const loopBody = bodyNodes.map((s) => emitStatement(s, layout, mod, binaryen));
  // Depth 0 keeps the bare break/continue labels; nested levels get a per-depth
  // suffix so a nested loop never aliases the outer targets. Label names are not
  // in the WASM binary (branches encode as relative depths), so this is
  // byte-identical to the single-loop form.
  const brk = depth === 0 ? "break" : `break_${depth}`;
  const cont = depth === 0 ? "continue" : `continue_${depth}`;
  return mod.block(null, [
    mod.local.set(counterLocal, mod.i32.const(0)),
    mod.block(brk, [
      mod.loop(
        cont,
        mod.block(null, [
          mod.br_if(
            brk,
            mod.i32.ge_s(mod.local.get(counterLocal, binaryen.i32), mod.i32.const(bound)),
          ),
          ...loopBody,
          mod.local.set(
            counterLocal,
            mod.i32.add(mod.local.get(counterLocal, binaryen.i32), mod.i32.const(step)),
          ),
          mod.br(cont),
        ]),
      ),
    ]),
  ]);
}

/**
 * publish scheduler emit (= sub-phase 7.3, `04-worklet-runtime.md` §7).
 *
 * For each state slot carrying a publish flag, inlined at the end of the process
 * function (`quantum` = samples per call):
 * 1. counter = `i32.load(counterOffset) + quantum`
 * 2. if local >= threshold:
 *    - copy the state value into publishShared (= per-type load + store)
 *    - i32.store(versionOffset, i32.load(versionOffset) + 1)
 *    - i32.store(counterOffset, local - threshold)  (= carry the remainder)
 *    else:
 *    - i32.store(counterOffset, local)
 *
 * threshold = `max(1, Math.round(sampleRate / rateFps))` = build-time const fold.
 * When one call spans more than a period (quantum > threshold), the slot is due
 * on every call and `local - threshold` would grow by `quantum - threshold` each
 * call until it overflows; the due path then keeps `local % threshold` instead.
 * At quantum <= threshold both forms are equal (local < 2 * threshold), so the
 * subtraction is kept there.
 */
function emitPublishScheduler(
  graph: CapturedGraph,
  layout: Layout,
  sampleRate: number,
  mod: BinaryenModule,
  binaryen: BinaryenAPI,
): number[] {
  const counterLocal = allocateLocal(mod, binaryen.i32);
  const quantum = layoutRenderQuantum(layout);
  const blocks: number[] = [];
  for (const decl of graph.declarations) {
    if (decl.kind !== "state" || decl.publish === undefined) continue;
    const stateOffset = layout.regions.states.slots[decl.name];
    const sharedOffset = layout.regions.publishShared.slots[decl.name];
    const counterOffset = layout.regions.publishCounters.slots[decl.name];
    /* v8 ignore next 3 — a state slot with publish is already pushed by layout =
       unreachable defensive guard */
    if (stateOffset === undefined || sharedOffset === undefined || counterOffset === undefined) {
      throw new Error(`unknown publish slot: ${decl.name}`);
    }
    const versionOffset = counterOffset + 4;
    // At least 1: a 0 threshold (rateFps above twice the rate) would make the
    // remainder below divide by zero.
    const threshold = Math.max(1, Math.round(sampleRate / decl.publish.rateFps));
    const carry = (counter: number): number =>
      quantum > threshold
        ? mod.i32.rem_s(counter, mod.i32.const(threshold))
        : mod.i32.sub(counter, mod.i32.const(threshold));

    // per-type load / store (= types carrying a publish flag are restricted to f32 / i32 / bool by Q42)
    const loadValue =
      decl.type === "f32"
        ? mod.f32.load(0, BYTES_PER_F32, mod.i32.const(stateOffset))
        : mod.i32.load(0, BYTES_PER_I32, mod.i32.const(stateOffset));
    const storeValueFn =
      decl.type === "f32"
        ? (value: number) => mod.f32.store(0, BYTES_PER_F32, mod.i32.const(sharedOffset), value)
        : (value: number) => mod.i32.store(0, BYTES_PER_I32, mod.i32.const(sharedOffset), value);

    blocks.push(
      mod.block(null, [
        // local counterLocal = i32.load(counterOffset) + quantum
        mod.local.set(
          counterLocal,
          mod.i32.add(
            mod.i32.load(0, BYTES_PER_I32, mod.i32.const(counterOffset)),
            mod.i32.const(quantum),
          ),
        ),
        mod.if(
          mod.i32.ge_s(mod.local.get(counterLocal, binaryen.i32), mod.i32.const(threshold)),
          // due path: copy + version increment + carry the counter past the threshold
          mod.block(null, [
            storeValueFn(loadValue),
            mod.i32.store(
              0,
              BYTES_PER_I32,
              mod.i32.const(versionOffset),
              mod.i32.add(
                mod.i32.load(0, BYTES_PER_I32, mod.i32.const(versionOffset)),
                mod.i32.const(1),
              ),
            ),
            mod.i32.store(
              0,
              BYTES_PER_I32,
              mod.i32.const(counterOffset),
              carry(mod.local.get(counterLocal, binaryen.i32)),
            ),
          ]),
          // not due path: just save the new counter
          mod.i32.store(
            0,
            BYTES_PER_I32,
            mod.i32.const(counterOffset),
            mod.local.get(counterLocal, binaryen.i32),
          ),
        ),
      ]),
    );
  }
  return blocks;
}

/** The binaryen float namespace for a scalar type (`f64` or `f32`). */
function floatNs(mod: BinaryenModule, type: ScalarType) {
  return type === "f64" ? mod.f64 : mod.f32;
}

/**
 * Type-dispatched `max` / `min`. WASM has native `f{32,64}.{max,min}` but **no**
 * integer max/min instruction, so `i32` / `i64` lower to `select(a {>|<} b, a, b)`
 * via a signed compare. The operand thunks are evaluated twice (once in the
 * compare, once in the selected branch); operands are pure side-effect-free
 * expressions with no intervening store, so both evaluations are identical.
 */
function emitMaxMin(
  mod: BinaryenModule,
  type: ScalarType,
  op: "max" | "min",
  emitA: () => number,
  emitB: () => number,
): number {
  if (type === "i32") {
    const cond = op === "max" ? mod.i32.gt_s(emitA(), emitB()) : mod.i32.lt_s(emitA(), emitB());
    return mod.select(cond, emitA(), emitB());
  }
  if (type === "i64") {
    const cond = op === "max" ? mod.i64.gt_s(emitA(), emitB()) : mod.i64.lt_s(emitA(), emitB());
    return mod.select(cond, emitA(), emitB());
  }
  return op === "max"
    ? floatNs(mod, type).max(emitA(), emitB())
    : floatNs(mod, type).min(emitA(), emitB());
}

/**
 * Type-dispatched `abs`. WASM has `f{32,64}.abs` but no integer abs, so `i32` /
 * `i64` lower to `select(x < 0, -x, x)` (= signed compare + negate). The operand
 * thunk is evaluated multiple times (pure side-effect-free expression → identical).
 */
function emitAbs(mod: BinaryenModule, type: ScalarType, emitX: () => number): number {
  if (type === "i32") {
    return mod.select(
      mod.i32.lt_s(emitX(), mod.i32.const(0)),
      emitNeg(mod, type, emitX()),
      emitX(),
    );
  }
  if (type === "i64") {
    return mod.select(
      mod.i64.lt_s(emitX(), i64Const(mod, 0n)),
      emitNeg(mod, type, emitX()),
      emitX(),
    );
  }
  return floatNs(mod, type).abs(emitX());
}

/**
 * Type-dispatched numeric binary op (= polymorphic arithmetic / comparison
 * lowering). `op` is the binaryen instruction name (= comparisons use `le` /
 * `ge`; the caller maps the AST kinds `lte` / `gte`). Integers are signed
 * (= `div_s` / `lt_s` etc.). `bool` operands (= `eq` of two bools) are i32 0/1.
 */
function emitNumericBinary(
  mod: BinaryenModule,
  type: ScalarType,
  op: "add" | "sub" | "mul" | "div" | "eq" | "lt" | "gt" | "le" | "ge",
  lhs: number,
  rhs: number,
): number {
  if (type === "i32" || type === "bool") {
    switch (op) {
      case "add":
        return mod.i32.add(lhs, rhs);
      case "sub":
        return mod.i32.sub(lhs, rhs);
      case "mul":
        return mod.i32.mul(lhs, rhs);
      case "div":
        return mod.i32.div_s(lhs, rhs);
      case "eq":
        return mod.i32.eq(lhs, rhs);
      case "lt":
        return mod.i32.lt_s(lhs, rhs);
      case "gt":
        return mod.i32.gt_s(lhs, rhs);
      case "le":
        return mod.i32.le_s(lhs, rhs);
      case "ge":
        return mod.i32.ge_s(lhs, rhs);
    }
  }
  // i64 = signed (= div_s / lt_s etc.). Comparisons return i32 (= bool 0/1).
  if (type === "i64") {
    switch (op) {
      case "add":
        return mod.i64.add(lhs, rhs);
      case "sub":
        return mod.i64.sub(lhs, rhs);
      case "mul":
        return mod.i64.mul(lhs, rhs);
      case "div":
        return mod.i64.div_s(lhs, rhs);
      case "eq":
        return mod.i64.eq(lhs, rhs);
      case "lt":
        return mod.i64.lt_s(lhs, rhs);
      case "gt":
        return mod.i64.gt_s(lhs, rhs);
      case "le":
        return mod.i64.le_s(lhs, rhs);
      case "ge":
        return mod.i64.ge_s(lhs, rhs);
    }
  }
  // f32 / f64.
  const fl = floatNs(mod, type);
  switch (op) {
    case "add":
      return fl.add(lhs, rhs);
    case "sub":
      return fl.sub(lhs, rhs);
    case "mul":
      return fl.mul(lhs, rhs);
    case "div":
      return fl.div(lhs, rhs);
    case "eq":
      return fl.eq(lhs, rhs);
    case "lt":
      return fl.lt(lhs, rhs);
    case "gt":
      return fl.gt(lhs, rhs);
    case "le":
      return fl.le(lhs, rhs);
    case "ge":
      return fl.ge(lhs, rhs);
  }
}

/**
 * `i64.const` from a bigint. binaryen 129's `i64.const` takes a single bigint
 * argument, but the bundled d.ts still has the old `(low, high)` signature
 * (= mismatched with the implementation). Inline-call the member expression and
 * cast = pass the types while preserving the `this` binding.
 */
function i64Const(mod: BinaryenModule, value: bigint): number {
  return (mod.i64.const as unknown as (value: bigint) => number)(value);
}

/** Type-dispatched negation. WASM has no integer `neg` = `0 - x`. */
function emitNeg(mod: BinaryenModule, type: ScalarType, x: number): number {
  if (type === "i32") return mod.i32.sub(mod.i32.const(0), x);
  if (type === "i64") return mod.i64.sub(i64Const(mod, 0n), x);
  return floatNs(mod, type).neg(x);
}

/**
 * Transcendental call (= sin / cos / tan / tanh / exp / log). The shared function
 * is `(f32) -> f32` (= Q17 polynomial approximation; the body is added by
 * `addMathFunctions`). An f64 operand goes through the f32 bridge:
 * `promote(call(demote(value)))`. Rather than duplicating the shared function per
 * type, the precision is normalized to f32-equivalent (~1e-4) (= the
 * type-agnostic approximate-math contract). `value` is an already-emitted
 * expression (= matching node.type).
 */
function emitTranscendental(
  mod: BinaryenModule,
  binaryen: BinaryenAPI,
  kind: "sin" | "cos" | "tan" | "tanh" | "exp" | "log",
  type: ScalarType,
  value: number,
): number {
  if (type === "f64") {
    return mod.f64.promote(
      mod.call(`${MATH_FN_PREFIX}${kind}`, [mod.f32.demote(value)], binaryen.f32),
    );
  }
  return mod.call(`${MATH_FN_PREFIX}${kind}`, [value], binaryen.f32);
}

/**
 * `pow(base, exponent)` call into the shared `(f32, f32) -> f32` function, with
 * the same f32 bridge as {@link emitTranscendental} for an f64 operand pair.
 */
function emitPow(
  mod: BinaryenModule,
  binaryen: BinaryenAPI,
  type: ScalarType,
  base: number,
  exponent: number,
): number {
  if (type === "f64") {
    return mod.f64.promote(
      mod.call(
        `${MATH_FN_PREFIX}pow`,
        [mod.f32.demote(base), mod.f32.demote(exponent)],
        binaryen.f32,
      ),
    );
  }
  return mod.call(`${MATH_FN_PREFIX}pow`, [base, exponent], binaryen.f32);
}

/**
 * Cross-precision convert lowering (= scalar constructors `f32(node)` etc.,
 * no-trap: integer truncation is saturating). Implements i32 ↔ f32 / i32 ↔ f64 /
 * f32 ↔ f64, i64 narrowing, and bool ↔ numeric. Widening to i64 (= i32/f32/.. →
 * i64) has no convert by the bigint-only construction convention (= use
 * `i64(BigInt(...))`).
 */
function emitConvert(mod: BinaryenModule, from: ScalarType, to: ScalarType, value: number): number {
  if (from === "i32" && to === "f32") return mod.f32.convert_s.i32(value);
  if (from === "f32" && to === "i32") return mod.i32.trunc_s_sat.f32(value);
  if (from === "i32" && to === "f64") return mod.f64.convert_s.i32(value);
  if (from === "f64" && to === "i32") return mod.i32.trunc_s_sat.f64(value);
  if (from === "f32" && to === "f64") return mod.f64.promote(value);
  if (from === "f64" && to === "f32") return mod.f32.demote(value);
  // i64 is bigint-only construction (= no widening convert), narrowing only: to
  // i32 is wrap (= the low 32 bits), and to f32 / f64 is a signed convert.
  if (from === "i64" && to === "i32") return mod.i32.wrap(value);
  if (from === "i64" && to === "f32") return mod.f32.convert_s.i64(value);
  if (from === "i64" && to === "f64") return mod.f64.convert_s.i64(value);
  // bool is internally i32 (= 0/1). To bool = `x != 0`; from bool = i32
  // (identity) / float (= signed convert to 0.0/1.0; 0/1 is the same value
  // signed or unsigned).
  if (to === "bool") {
    if (from === "i32") return mod.i32.ne(value, mod.i32.const(0));
    if (from === "i64") return mod.i64.ne(value, i64Const(mod, 0n));
    if (from === "f32") return mod.f32.ne(value, mod.f32.const(0));
    if (from === "f64") return mod.f64.ne(value, mod.f64.const(0));
  }
  if (from === "bool") {
    if (to === "i32") return value; // already i32 0/1
    if (to === "f32") return mod.f32.convert_s.i32(value);
    if (to === "f64") return mod.f64.convert_s.i32(value);
  }
  /* v8 ignore next 2 — the remaining pairs are only widening to i64 (= no convert by convention) = unreachable */
  throw new Error(`unworklet: convert ${from} → ${to} not implemented yet`);
}

// ─────────────────────────────────────────────────────────────────────────
// buffer scalar access (= `01-dsl.md` §3.2). element ptr = base + index ×
// sizeof. u8 is a 1-byte load8_u / store8 (= the low 8 bits); bool is an i32 word.
// ─────────────────────────────────────────────────────────────────────────

const BUFFER_ELEMENT_BYTES_EMIT: Record<BufferElementType, number> = {
  f32: 4,
  f64: 8,
  i32: 4,
  i64: 8,
  bool: 4,
  u8: 1,
};

/** element pointer = bufferBase + index × sizeof(elementType). */
function bufferElementPtr(
  mod: BinaryenModule,
  base: number,
  elementType: BufferElementType,
  indexExpr: number,
): number {
  return mod.i32.add(
    mod.i32.const(base),
    mod.i32.mul(indexExpr, mod.i32.const(BUFFER_ELEMENT_BYTES_EMIT[elementType])),
  );
}

/**
 * Clamp a user buffer index into `[0, length - 1]` so an out-of-range
 * `buffer[i]` saturates to the nearest element instead of trapping or
 * reading/writing an adjacent memory region (the audio path must never trap —
 * a single trap latches the processor to permanent silence). The index is
 * evaluated exactly once, then clamped using a local owned by this operation.
 */
function clampBufferIndex(
  mod: BinaryenModule,
  binaryen: BinaryenAPI,
  indexExpr: number,
  length: number,
  // Elements the access touches starting at the index: 1 for scalar
  // loads/stores, 4 for the v128 lane ops (so the whole 16-byte access
  // saturates inside the buffer, not just its first lane).
  span = 1,
): number {
  const indexLocal = allocateLocal(mod, binaryen.i32);
  const clamp = (): number => mod.local.get(indexLocal, binaryen.i32);
  const upper = (): number => mod.i32.const(Math.max(0, length - span));
  return mod.block(
    null,
    [
      mod.local.set(indexLocal, indexExpr),
      // clamp = min(clamp, length - 1)
      mod.local.set(indexLocal, mod.select(mod.i32.gt_s(clamp(), upper()), upper(), clamp())),
      // clamp = max(clamp, 0)
      mod.local.set(
        indexLocal,
        mod.select(mod.i32.lt_s(clamp(), mod.i32.const(0)), mod.i32.const(0), clamp()),
      ),
      clamp(),
    ],
    binaryen.i32,
  );
}

/**
 * Address of sample `offset` in an audio input / output channel or a param
 * block starting at `base`. The offset saturates to `[0, renderQuantumSize - 1]`
 * like a buffer index, so `i - 1` at sample 0 neither traps nor reads the
 * previous channel or port.
 */
function sampleOffsetPtr(
  offset: AstNode,
  base: number,
  layout: Layout,
  mod: BinaryenModule,
  binaryen: BinaryenAPI,
): number {
  return mod.i32.add(
    mod.i32.const(base),
    mod.i32.mul(
      clampBufferIndex(
        mod,
        binaryen,
        emitExpression(offset, layout, mod, binaryen),
        layoutRenderQuantum(layout),
      ),
      mod.i32.const(BYTES_PER_F32),
    ),
  );
}

function emitBufferLoad(mod: BinaryenModule, elementType: BufferElementType, ptr: number): number {
  switch (elementType) {
    case "f32":
      return mod.f32.load(0, BYTES_PER_F32, ptr);
    case "f64":
      return mod.f64.load(0, BYTES_PER_F64, ptr);
    case "i32":
    case "bool":
      return mod.i32.load(0, BYTES_PER_I32, ptr);
    case "i64":
      return mod.i64.load(0, BYTES_PER_I64, ptr);
    case "u8":
      // u8 = zero-extended low 8 bits → Node<'i32'>.
      return mod.i32.load8_u(0, 1, ptr);
  }
}

function emitBufferStore(
  mod: BinaryenModule,
  binaryen: BinaryenAPI,
  elementType: BufferElementType,
  ptr: number,
  value: number,
): number {
  switch (elementType) {
    case "f32":
      // Buffer stores carry delay-line / comb feedback — flush subnormals the
      // way scalar state stores do, or a decaying tail parks in the denormal
      // range and costs 10-100× CPU on the audio thread (issue #27).
      return mod.f32.store(0, BYTES_PER_F32, ptr, subnormalGuardF32Expr(mod, binaryen, value));
    case "f64":
      return mod.f64.store(0, BYTES_PER_F64, ptr, subnormalGuardF64Expr(mod, binaryen, value));
    case "i32":
    case "bool":
      return mod.i32.store(0, BYTES_PER_I32, ptr, value);
    case "i64":
      return mod.i64.store(0, BYTES_PER_I64, ptr, value);
    case "u8":
      // store only the low 8 bits (= i32.store8).
      return mod.i32.store8(0, 1, ptr, value);
  }
}

/** Convert a loaded buffer element to f32 (= for f32-domain interpolation). */
function bufferElementToF32(
  mod: BinaryenModule,
  elementType: BufferElementType,
  loaded: number,
): number {
  switch (elementType) {
    case "f32":
      return loaded;
    case "f64":
      return mod.f32.demote(loaded);
    case "i32":
    case "bool":
    case "u8":
      return mod.f32.convert_s.i32(loaded);
    case "i64":
      return mod.f32.convert_s.i64(loaded);
  }
}

/** Convert an interpolated f32 back to the element's surfaced scalar type. */
function f32ToBufferElement(
  mod: BinaryenModule,
  elementType: BufferElementType,
  value: number,
): number {
  switch (elementType) {
    case "f32":
      return value;
    case "f64":
      return mod.f64.promote(value);
    case "i32":
    case "bool":
    case "u8":
      return mod.i32.trunc_s_sat.f32(value);
    case "i64":
      return mod.i64.trunc_s_sat.f32(value);
  }
}

/**
 * `buffer.readInterpolated(pos)` = linear interpolation (= 2-tap). pos is held in
 * an f32 local, and i0 = trunc(pos) is held in an i32 local (= avoids double
 * evaluation). frac = pos - i0, a = buf[i0], b = buf[i0+1], result =
 * a + (b - a)·frac. Like `clampBufferIndex`, a runtime pos saturates instead of
 * reaching past the buffer: pos is clamped to [0, size - 1] (NaN to 0) and the
 * second tap to size - 1, so pos = size - 1 reads the last element at both taps
 * with frac 0 and returns it exactly (interpolating from size - 2 with frac 1
 * would compute a + (b - a)·1, which f32 can round away or overflow). A
 * one-element buffer reads its element at both taps. The interpolation is done in the f32
 * domain (= convert the element to f32, compute, then convert back to the
 * element's scalar type). f64 buffers are also done in the f32 domain (= no
 * audible difference for wavetable use, same approach as Q17).
 */
function emitBufferReadInterpolated(
  node: AstNode & { kind: "bufferReadInterpolated" },
  layout: Layout,
  mod: BinaryenModule,
  binaryen: BinaryenAPI,
): number {
  const indexLocal = allocateLocal(mod, binaryen.i32);
  const positionLocal = allocateLocal(mod, binaryen.f32);
  const base = layout.regions.buffers.slots[node.name];
  if (base === undefined) {
    throw new Error(`unknown buffer: ${node.name}`);
  }
  const et = node.elementType;
  const f = binaryen.f32;
  const i = binaryen.i32;
  const i0 = (): number => mod.local.get(indexLocal, i);
  const pos = (): number => mod.local.get(positionLocal, f);
  const size = layout.regions.buffers.lengths[node.name]!;
  const lastPos = (): number => mod.f32.const(size - 1);
  const aF32 = bufferElementToF32(
    mod,
    et,
    emitBufferLoad(mod, et, bufferElementPtr(mod, base, et, i0())),
  );
  const bF32 = bufferElementToF32(
    mod,
    et,
    emitBufferLoad(
      mod,
      et,
      // i1 = i0 + (i0 < size - 1): the next element, or i0 itself at the last one.
      bufferElementPtr(
        mod,
        base,
        et,
        mod.i32.add(i0(), mod.i32.lt_s(i0(), mod.i32.const(size - 1))),
      ),
    ),
  );
  // frac = pos - f32(i0)
  const frac = mod.f32.sub(mod.local.get(positionLocal, f), mod.f32.convert_s.i32(i0()));
  // result = a + (b - a)·frac  (f32 domain)
  const interp = mod.f32.add(aF32, mod.f32.mul(mod.f32.sub(bF32, aF32), frac));
  const resultScalar = et === "u8" ? "i32" : et;
  const resultTy =
    resultScalar === "f64"
      ? binaryen.f64
      : resultScalar === "f32"
        ? binaryen.f32
        : resultScalar === "i64"
          ? binaryen.i64
          : binaryen.i32;
  return mod.block(
    null,
    [
      mod.local.set(positionLocal, emitExpression(node.pos, layout, mod, binaryen)),
      mod.local.set(
        positionLocal,
        mod.select(mod.f32.ge(pos(), mod.f32.const(0)), pos(), mod.f32.const(0)),
      ),
      mod.local.set(positionLocal, mod.select(mod.f32.gt(pos(), lastPos()), lastPos(), pos())),
      mod.local.set(indexLocal, mod.i32.trunc_s_sat.f32(pos())),
      f32ToBufferElement(mod, et, interp),
    ],
    resultTy,
  );
}

// ─────────────────────────────────────────────────────────────────────────
// typed-array payload reads (= `01-dsl.md` §4.3, message onReceive handler).
// The input slot's [payloadLen, payloadOffset] plus the
// per-message payloadContent region base give index-read access to the
// variable-length content / its element count.
// ─────────────────────────────────────────────────────────────────────────

function payloadSlotMeta(
  node: AstNode & { kind: "payloadFieldRead" | "payloadFieldLength" },
  layout: Layout,
): { offsetInSlot: number; contentBase: number; elemBytes: number } {
  const slot = layout.regions.messageRings.slots[node.messageName];
  /* v8 ignore next 3 — payloadFieldRead/Length references a declared message via the proxy = unreachable guard */
  if (slot === undefined) {
    throw new Error(`unknown message: ${node.messageName}`);
  }
  const field = slot.fields.find((f) => f.name === node.field);
  /* v8 ignore next 3 — the field is already pushed to decl.fields via the proxy = unreachable guard */
  if (field === undefined) {
    throw new Error(`unknown message payload field: ${node.messageName}.${node.field}`);
  }
  const content = layout.regions.payloadContent.messageSlots[node.messageName];
  /* v8 ignore next 3 — a message with a typed-array field already has its slot pushed in payloadContent */
  if (content === undefined) {
    throw new Error(`unknown payloadContent for message: ${node.messageName}`);
  }
  return {
    offsetInSlot: field.offsetInSlot,
    contentBase: content.base,
    elemBytes: BUFFER_ELEMENT_BYTES_EMIT[node.elementType],
  };
}

function emitPayloadFieldLength(
  node: AstNode & { kind: "payloadFieldLength" },
  layout: Layout,
  mod: BinaryenModule,
  binaryen: BinaryenAPI,
): number {
  const { offsetInSlot, elemBytes } = payloadSlotMeta(node, layout);
  // Load payloadLen (= bytes) from the slot; element count = payloadLen / sizeof.
  const payloadLen = mod.i32.load(
    0,
    BYTES_PER_I32,
    mod.i32.add(
      mod.local.get(localsFor(mod).inputSlot!, binaryen.i32),
      mod.i32.const(offsetInSlot),
    ),
  );
  return mod.i32.div_s(payloadLen, mod.i32.const(elemBytes));
}

function emitPayloadFieldRead(
  node: AstNode & { kind: "payloadFieldRead" },
  layout: Layout,
  mod: BinaryenModule,
  binaryen: BinaryenAPI,
): number {
  const indexLocal = allocateLocal(mod, binaryen.i32);
  const { offsetInSlot, contentBase, elemBytes } = payloadSlotMeta(node, layout);
  const slotPtr = (): number => mod.local.get(localsFor(mod).inputSlot!, binaryen.i32);
  // length = payloadLen (bytes) / sizeof. OOB-clamp upper bound = length - 1.
  const upper = (): number =>
    mod.i32.sub(
      mod.i32.div_s(
        mod.i32.load(0, BYTES_PER_I32, mod.i32.add(slotPtr(), mod.i32.const(offsetInSlot))),
        mod.i32.const(elemBytes),
      ),
      mod.i32.const(1),
    );
  const clamp = (): number => mod.local.get(indexLocal, binaryen.i32);
  // Load payloadOffset (= byte offset within contentBase) from the slot's offsetInSlot+4.
  const payloadOffset = mod.i32.load(
    0,
    BYTES_PER_I32,
    mod.i32.add(slotPtr(), mod.i32.const(offsetInSlot + 4)),
  );
  // addr = contentBase + payloadOffset + clampedIdx × sizeof (= clampedIdx is the
  // value already rounded into [0, length-1] within the block, read via local.get).
  const addr = mod.i32.add(
    mod.i32.add(mod.i32.const(contentBase), payloadOffset),
    mod.i32.mul(clamp(), mod.i32.const(elemBytes)),
  );
  const blockType =
    node.elementType === "f32"
      ? binaryen.f32
      : node.elementType === "f64"
        ? binaryen.f64
        : node.elementType === "i64"
          ? binaryen.i64
          : binaryen.i32; // i32 / bool / u8
  // length = payloadLen / sizeof (= element count). Used to detect an empty payload (length 0).
  const lengthExpr = (): number =>
    mod.i32.div_s(
      mod.i32.load(0, BYTES_PER_I32, mod.i32.add(slotPtr(), mod.i32.const(offsetInSlot))),
      mod.i32.const(elemBytes),
    );
  // The 0 returned when length === 0 (= the zero for each elementType).
  const zeroConst =
    node.elementType === "f32"
      ? mod.f32.const(0)
      : node.elementType === "f64"
        ? mod.f64.const(0)
        : node.elementType === "i64"
          ? i64Const(mod, 0n)
          : mod.i32.const(0); // i32 / bool / u8
  // §4.3 select carrier-clamp: evaluate idx once → round into [0, length-1] with
  // a two-stage select → content load. Even on OOB (idx ≥ length or < 0), addr
  // stays within the payload and does not trap. However, when length === 0
  // (= empty payload), upper = -1 collapses the clamp to idx 0, which would leak
  // stale content bytes from a chunk that has no bytes written (= leftover from
  // the payload that last used that chunk). Reject length === 0 with a select and
  // return 0.
  return mod.block(
    null,
    [
      mod.local.set(indexLocal, emitExpression(node.index, layout, mod, binaryen)),
      // clamp = min(clamp, length - 1)
      mod.local.set(indexLocal, mod.select(mod.i32.gt_s(clamp(), upper()), upper(), clamp())),
      // clamp = max(clamp, 0)
      mod.local.set(
        indexLocal,
        mod.select(mod.i32.lt_s(clamp(), mod.i32.const(0)), mod.i32.const(0), clamp()),
      ),
      // length === 0 → 0, otherwise the clamped content load (= prevents stale leak from an empty payload).
      mod.select(mod.i32.eqz(lengthExpr()), zeroConst, emitBufferLoad(mod, node.elementType, addr)),
    ],
    blockType,
  );
}

// buf.copyFrom(payloadField) = bulk `memory.copy` from the content region into
// the buffer (= Q31-c). copyBytes = min(payloadLen, bufferSize × sizeof)
// (= min(buf.size, src.length) expressed in bytes).
function emitBufferCopyFrom(
  node: AstNode & { kind: "bufferCopyFrom" },
  layout: Layout,
  mod: BinaryenModule,
  binaryen: BinaryenAPI,
): number {
  const base = layout.regions.buffers.slots[node.bufferName];
  /* v8 ignore next 3 — the buffer is declared = its slot is already pushed in layout, unreachable guard */
  if (base === undefined) {
    throw new Error(`unknown buffer: ${node.bufferName}`);
  }
  const slot = layout.regions.messageRings.slots[node.messageName];
  const field = slot?.fields.find((f) => f.name === node.field);
  const content = layout.regions.payloadContent.messageSlots[node.messageName];
  /* v8 ignore next 3 — a message with a typed-array field already has its slot + payloadContent pushed */
  if (slot === undefined || field === undefined || content === undefined) {
    throw new Error(`unknown message payload field: ${node.messageName}.${node.field}`);
  }
  const elemBytes = BUFFER_ELEMENT_BYTES_EMIT[node.elementType];
  // Load payloadLen (= bytes) / payloadOffset from the slot (= a fresh node per evaluation).
  const slotPtr = (): number => mod.local.get(localsFor(mod).inputSlot!, binaryen.i32);
  const payloadLen = (): number =>
    mod.i32.load(0, BYTES_PER_I32, mod.i32.add(slotPtr(), mod.i32.const(field.offsetInSlot)));
  const payloadOffset = mod.i32.load(
    0,
    BYTES_PER_I32,
    mod.i32.add(slotPtr(), mod.i32.const(field.offsetInSlot + 4)),
  );
  const destCapBytes = (): number => mod.i32.const(node.bufferSize * elemBytes);
  // copyBytes = min(payloadLen, destCapBytes) = select(len < cap, len, cap).
  const copyBytes = mod.select(
    mod.i32.lt_u(payloadLen(), destCapBytes()),
    payloadLen(),
    destCapBytes(),
  );
  const destAddr = mod.i32.const(base);
  const srcAddr = mod.i32.add(mod.i32.const(content.base), payloadOffset);
  return mod.memory.copy(destAddr, srcAddr, copyBytes);
}

function emitVec(
  node: AstNode,
  layout: Layout,
  mod: BinaryenModule,
  binaryen: BinaryenAPI,
): number {
  return emitValue(node, true, layout, mod, binaryen);
}

export function emitExpression(
  node: AstNode,
  layout: Layout,
  mod: BinaryenModule,
  binaryen: BinaryenAPI,
): number {
  return emitValue(node, false, layout, mod, binaryen);
}

/**
 * A DSL `Node` used in several places is one AST object, and emitting it once
 * per use doubles the code with every level of nested reuse. So a top-level
 * value first stores each operand it reads more than once into a local, then
 * emits itself reading those locals. Every value is pure apart from a noise
 * draw, and every operand is evaluated whenever its expression is (`select`
 * included), so computing the stored operands first changes no result.
 */
function emitValue(
  node: AstNode,
  vec: boolean,
  layout: Layout,
  mod: BinaryenModule,
  binaryen: BinaryenAPI,
): number {
  const lower = (value: AstNode, asVec: boolean): number =>
    asVec
      ? emitVecInScope(value, layout, mod, binaryen)
      : withLocalScope(mod, () => emitExpressionInScope(value, layout, mod, binaryen));
  const locals = localsFor(mod);
  if (locals.shared !== undefined) {
    const local = locals.shared.get(node);
    // A JavaScript caller can read one value as both a vector and a scalar;
    // lowering the mismatched read reaches the check that rejects it.
    if (local === undefined || (locals.types[local] === binaryen.v128) !== vec) {
      return lower(node, vec);
    }
    return mod.local.get(local, locals.types[local]!);
  }
  const shared = new Map<AstNode, number>();
  locals.shared = shared;
  try {
    const repeated = repeatedOperands(node);
    if (repeated.length === 0) return lower(node, vec);
    return withLocalScope(mod, () => {
      const stores = repeated.map(({ operand, asVec }) => {
        const value = withLocalScope(mod, () => lower(operand, asVec));
        const local = allocateLocal(mod, binaryen.getExpressionType(value));
        shared.set(operand, local);
        return mod.local.set(local, value);
      });
      const value = lower(node, vec);
      return mod.block(null, [...stores, value], binaryen.getExpressionType(value));
    });
  } finally {
    locals.shared = undefined;
  }
}

/**
 * The operands `root` evaluates more than once, children before parents, each
 * with whether it is read as a vector. A literal, a loop counter or a captured
 * read is already a single constant or `local.get`. A value containing a noise
 * draw stays out: each of its evaluations advances the generator.
 */
function repeatedOperands(root: AstNode): Array<{ operand: AstNode; asVec: boolean }> {
  const reads = new Map<AstNode, { count: number; asVec: boolean }>();
  const advancing = new Set<AstNode>();
  const order: AstNode[] = [];
  const visit = (node: AstNode): void => {
    for (const [operand, evaluations, asVec] of operandsOf(node)) {
      const seen = reads.get(operand);
      if (seen === undefined) {
        reads.set(operand, { count: evaluations, asVec });
        visit(operand);
      } else {
        seen.count += evaluations;
      }
      if (advancing.has(operand)) advancing.add(node);
    }
    if (node.kind === "noiseSourceNext") advancing.add(node);
    order.push(node);
  };
  visit(root);
  return order.flatMap((operand) => {
    const read = reads.get(operand);
    return read !== undefined &&
      read.count > 1 &&
      !advancing.has(operand) &&
      operand.kind !== "literal" &&
      operand.kind !== "loopCounter" &&
      operand.kind !== "tempRef"
      ? [{ operand, asVec: read.asVec }]
      : [];
  });
}

const isInteger = (type: ScalarType): boolean => type === "i32" || type === "i64";

/**
 * Each operand a value's lowering evaluates: how many times, and whether as a
 * vector. Integer max / min / abs / clamp have no WASM instruction; their
 * compare + select evaluates an operand more than once (see `emitMaxMin`,
 * `emitAbs`).
 */
function operandsOf(
  node: AstNode,
): ReadonlyArray<readonly [operand: AstNode, evaluations: number, asVec: boolean]> {
  switch (node.kind) {
    case "mul":
    case "add":
    case "sub":
    case "div":
    case "mod":
    case "pow":
    case "eq":
    case "lt":
    case "gt":
    case "lte":
    case "gte":
    case "and":
    case "or":
      return [
        [node.lhs, 1, false],
        [node.rhs, 1, false],
      ];
    case "max":
    case "min": {
      const evaluations = isInteger(node.type) ? 2 : 1;
      return [
        [node.lhs, evaluations, false],
        [node.rhs, evaluations, false],
      ];
    }
    case "abs":
      return [[node.value, isInteger(node.type) ? 3 : 1, false]];
    case "clamp": {
      const integer = isInteger(node.type);
      return [
        [node.x, integer ? 4 : 1, false],
        [node.lo, integer ? 4 : 1, false],
        [node.hi, integer ? 2 : 1, false],
      ];
    }
    case "neg":
    case "not":
    case "sqrt":
    case "floor":
    case "ceil":
    case "frac":
    case "sin":
    case "cos":
    case "tan":
    case "exp":
    case "log":
    case "tanh":
    case "convert":
    case "vecSplat":
      return [[node.value, 1, false]];
    case "select":
      return [
        [node.cond, 1, false],
        [node.ifTrue, 1, false],
        [node.ifFalse, 1, false],
      ];
    case "vecConst":
      return node.lanes.map((lane) => [lane, 1, false] as const);
    case "vecAdd":
    case "vecSub":
    case "vecMul":
    case "vecDiv":
      return [
        [node.lhs, 1, true],
        [node.rhs, 1, true],
      ];
    case "vecLane":
    case "vecSumLanes":
      return [[node.value, 1, true]];
    case "audioInRead":
    case "paramAt":
    case "bufferLoadVec":
      return [[node.offset, 1, false]];
    case "bufferRead":
    case "payloadFieldRead":
      return [[node.index, 1, false]];
    case "bufferReadInterpolated":
      return [[node.pos, 1, false]];
    case "literal":
    case "loopCounter":
    case "noiseSourceNext":
    case "stateLoad":
    case "tempRef":
    case "messageFieldRead":
    case "midiFieldRead":
    case "midiSysexLength":
    case "payloadFieldLength":
    // Statements are never operands; the emitter rejects one used as a value.
    case "audioOutWrite":
    case "forSample":
    case "forIndex":
    case "stateStore":
    case "eventEmitIf":
    case "messageOnReceive":
    case "bufferWrite":
    case "bufferCopyFrom":
    case "bufferStoreVec":
    case "everyNSamples":
    case "tempAssign":
    case "midiOnEvent":
    case "midiEmitIf":
    case "midiSysexCopy":
      return [];
  }
}

// SIMD f32x4 vec-producing node → v128 expr (= §7). vec4 = splat lane0 +
// replace_lane 1/2/3, splat = broadcast, binary = f32x4.add/sub/mul/div. Scalar
// lane arguments go through emitExpression (= f32 path); vec operands recurse
// through emitVec.
function emitVecInScope(
  node: AstNode,
  layout: Layout,
  mod: BinaryenModule,
  binaryen: BinaryenAPI,
): number {
  const scalar = (n: AstNode): number => emitExpression(n, layout, mod, binaryen);
  const vec = (n: AstNode): number => emitVec(n, layout, mod, binaryen);
  switch (node.kind) {
    case "tempRef":
      if (node.type !== "f32x4") {
        throw new Error(`unworklet: expected f32x4 node in vec position, got '${node.kind}'`);
      }
      return mod.local.get(node.tempId, binaryen.v128);
    case "vecSplat":
      return mod.f32x4.splat(scalar(node.value));
    case "vecConst": {
      let v = mod.f32x4.splat(scalar(node.lanes[0]));
      v = mod.f32x4.replace_lane(v, 1, scalar(node.lanes[1]));
      v = mod.f32x4.replace_lane(v, 2, scalar(node.lanes[2]));
      v = mod.f32x4.replace_lane(v, 3, scalar(node.lanes[3]));
      return v;
    }
    case "vecAdd":
      return mod.f32x4.add(vec(node.lhs), vec(node.rhs));
    case "vecSub":
      return mod.f32x4.sub(vec(node.lhs), vec(node.rhs));
    case "vecMul":
      return mod.f32x4.mul(vec(node.lhs), vec(node.rhs));
    case "vecDiv":
      return mod.f32x4.div(vec(node.lhs), vec(node.rhs));
    case "bufferLoadVec": {
      const base = layout.regions.buffers.slots[node.name];
      /* v8 ignore next 3 — the buffer is declared = its slot is already pushed in layout = unreachable */
      if (base === undefined) {
        throw new Error(`unknown buffer: ${node.name}`);
      }
      // addr = bufferBase + offset × 4 (f32 element). v128.load = 4 lanes (16
      // bytes), so the offset saturates to [0, size-4] like the scalar
      // `buffer[i]` clamp — an out-of-range vector access must neither trap
      // (permanent-silence latch) nor read a neighboring region.
      const addr = mod.i32.add(
        mod.i32.const(base),
        mod.i32.mul(
          clampBufferIndex(
            mod,
            binaryen,
            scalar(node.offset),
            layout.regions.buffers.lengths[node.name]!,
            4,
          ),
          mod.i32.const(BYTES_PER_F32),
        ),
      );
      return mod.v128.load(0, BYTES_PER_F32, addr);
    }
    /* v8 ignore next 2 — a scalar node in vec position is ruled out by types = unreachable */
    default:
      throw new Error(`unworklet: expected f32x4 node in vec position, got '${node.kind}'`);
  }
}

function emitExpressionInScope(
  node: AstNode,
  layout: Layout,
  mod: BinaryenModule,
  binaryen: BinaryenAPI,
): number {
  switch (node.kind) {
    case "literal": {
      // An i64 literal is a bigint (= Q33-c).
      if (node.type === "i64") {
        return i64Const(mod, BigInt(node.value));
      }
      // bool has the internal i32 representation (= 0/1), so it lowers to
      // i32.const (= boolean branch literals of select, etc.). Everything else is
      // a JS number.
      const value = Number(node.value);
      switch (node.type) {
        case "f32":
          return mod.f32.const(value);
        case "f64":
          return mod.f64.const(value);
        case "i32":
        case "bool":
          return mod.i32.const(value);
      }
    }
    case "loopCounter":
      // Read this level's own counter local, so an outer `i` read inside an inner
      // loop body (= a lower depth) still reads the outer counter.
      return mod.local.get(loopCounterLocal(mod, binaryen, node.depth ?? 0), binaryen.i32);
    case "mul":
    case "add":
    case "sub":
    case "div":
      return emitNumericBinary(
        mod,
        node.type,
        node.kind,
        emitExpression(node.lhs, layout, mod, binaryen),
        emitExpression(node.rhs, layout, mod, binaryen),
      );
    case "mod": {
      if (node.type === "i32") {
        return mod.i32.rem_s(
          emitExpression(node.lhs, layout, mod, binaryen),
          emitExpression(node.rhs, layout, mod, binaryen),
        );
      }
      if (node.type === "i64") {
        return mod.i64.rem_s(
          emitExpression(node.lhs, layout, mod, binaryen),
          emitExpression(node.rhs, layout, mod, binaryen),
        );
      }
      const type = node.type === "f64" ? "f64" : "f32";
      return mod.call(
        remainderFunction(type, mod, binaryen),
        [
          emitExpression(node.lhs, layout, mod, binaryen),
          emitExpression(node.rhs, layout, mod, binaryen),
        ],
        binaryen[type],
      );
    }
    case "abs":
      return emitAbs(mod, node.type, () => emitExpression(node.value, layout, mod, binaryen));
    case "neg":
      return emitNeg(mod, node.type, emitExpression(node.value, layout, mod, binaryen));
    case "not":
      // bool is internally i32 0/1; logical negation is a single `i32.eqz`
      // (= "equals zero": 1 if the operand is 0, else 0).
      return mod.i32.eqz(emitExpression(node.value, layout, mod, binaryen));
    case "and":
      // bool is internally i32 0/1; bitwise `i32.and` on 0/1 operands matches
      // logical AND exactly (1&1=1, 1&0=0, 0&1=0, 0&0=0). No branch, no
      // short-circuit — both sides always evaluated (audio-rate DSP context).
      return mod.i32.and(
        emitExpression(node.lhs, layout, mod, binaryen),
        emitExpression(node.rhs, layout, mod, binaryen),
      );
    case "or":
      // Same reasoning as `and` — bitwise `i32.or` on 0/1 = logical OR.
      return mod.i32.or(
        emitExpression(node.lhs, layout, mod, binaryen),
        emitExpression(node.rhs, layout, mod, binaryen),
      );
    case "sqrt":
      return floatNs(mod, node.type).sqrt(emitExpression(node.value, layout, mod, binaryen));
    case "floor":
      return floatNs(mod, node.type).floor(emitExpression(node.value, layout, mod, binaryen));
    case "ceil":
      return floatNs(mod, node.type).ceil(emitExpression(node.value, layout, mod, binaryen));
    // frac(x) = x - floor(x) (= GLSL fract, result in [0,1)). x is tee'd into
    // valueLocal so it is evaluated once, then re-fetched on the floor side
    // with get (= avoids double evaluation).
    case "frac": {
      const valueLocal = allocateLocal(mod, binaryenTypeOf(node.type, binaryen));
      if (node.type === "f64") {
        const teedF64 = mod.local.tee(
          valueLocal,
          emitExpression(node.value, layout, mod, binaryen),
          binaryen.f64,
        );
        return mod.f64.sub(teedF64, mod.f64.floor(mod.local.get(valueLocal, binaryen.f64)));
      }
      const teed = mod.local.tee(
        valueLocal,
        emitExpression(node.value, layout, mod, binaryen),
        binaryen.f32,
      );
      return mod.f32.sub(teed, mod.f32.floor(mod.local.get(valueLocal, binaryen.f32)));
    }
    // The polynomial-approximation math primitives call a shared function
    // (= `(f32) -> f32`). The f64 form uses the f32 bridge: demote → call →
    // promote (= Q17 = the type-agnostic approximate-math contract, precision
    // f32-equivalent ~1e-4).
    case "sin":
    case "cos":
    case "tan":
    case "exp":
    case "log":
    case "tanh":
      return emitTranscendental(
        mod,
        binaryen,
        node.kind,
        node.type,
        emitExpression(node.value, layout, mod, binaryen),
      );
    case "pow":
      return emitPow(
        mod,
        binaryen,
        node.type,
        emitExpression(node.lhs, layout, mod, binaryen),
        emitExpression(node.rhs, layout, mod, binaryen),
      );
    case "max":
    case "min":
      return emitMaxMin(
        mod,
        node.type,
        node.kind,
        () => emitExpression(node.lhs, layout, mod, binaryen),
        () => emitExpression(node.rhs, layout, mod, binaryen),
      );
    // Comparison (= result is i32 0/1 = the internal bool representation, matching
    // the existing bool=i32 representation used by state.bool / select cond /
    // emitIf cond).
    case "eq":
      return emitNumericBinary(
        mod,
        node.type,
        "eq",
        emitExpression(node.lhs, layout, mod, binaryen),
        emitExpression(node.rhs, layout, mod, binaryen),
      );
    case "lt":
      return emitNumericBinary(
        mod,
        node.type,
        "lt",
        emitExpression(node.lhs, layout, mod, binaryen),
        emitExpression(node.rhs, layout, mod, binaryen),
      );
    case "gt":
      return emitNumericBinary(
        mod,
        node.type,
        "gt",
        emitExpression(node.lhs, layout, mod, binaryen),
        emitExpression(node.rhs, layout, mod, binaryen),
      );
    case "lte":
      return emitNumericBinary(
        mod,
        node.type,
        "le",
        emitExpression(node.lhs, layout, mod, binaryen),
        emitExpression(node.rhs, layout, mod, binaryen),
      );
    case "gte":
      return emitNumericBinary(
        mod,
        node.type,
        "ge",
        emitExpression(node.lhs, layout, mod, binaryen),
        emitExpression(node.rhs, layout, mod, binaryen),
      );
    // clamp(x, lo, hi) = min(max(x, lo), hi). Each operand is emitted exactly once
    // = no double evaluation = no temp local needed. The degenerate lo > hi case
    // returns hi (= max(x,lo) >= lo > hi, so min(..., hi) = hi), a deterministic
    // behavior.
    case "clamp":
      // clamp(x, lo, hi) = min(max(x, lo), hi). Integers go through emitMaxMin's
      // compare+select (= avoids the malformed WASM of f32.min/max with integer
      // operands); floats use native f{32,64}.
      return emitMaxMin(
        mod,
        node.type,
        "min",
        () =>
          emitMaxMin(
            mod,
            node.type,
            "max",
            () => emitExpression(node.x, layout, mod, binaryen),
            () => emitExpression(node.lo, layout, mod, binaryen),
          ),
        () => emitExpression(node.hi, layout, mod, binaryen),
      );
    // select(cond, then, else) = WASM `select` instruction (= eager: evaluates all
    // 3 arguments before choosing). then / else are pure side-effect-free
    // expressions, so eager evaluation does not change the meaning. cond is i32
    // (= bool 0/1).
    case "select":
      return mod.select(
        emitExpression(node.cond, layout, mod, binaryen),
        emitExpression(node.ifTrue, layout, mod, binaryen),
        emitExpression(node.ifFalse, layout, mod, binaryen),
      );
    case "convert":
      return emitConvert(
        mod,
        node.from,
        node.type,
        emitExpression(node.value, layout, mod, binaryen),
      );
    // noiseSource.next() — advance the declared slot's xorshift32 state by one
    // step, store it back, and return the fresh signed i32 mapped to f32
    // `[-1, 1)` via multiplication by `1 / 2^31`. The three xorshift steps
    // (`h ^= h << 13`, `h ^= h >>> 17`, `h ^= h << 5`) reference the running
    // hash multiple times each; an operation-owned local holds the value.
    case "noiseSourceNext": {
      const slotOffset = layout.regions.noiseSources?.slots[node.name];
      /* v8 ignore next 2 — a noiseSourceNext requires a preceding noiseSource declaration */
      if (slotOffset === undefined) throw new Error(`unknown noise source slot: ${node.name}`);
      // hstep(shift, dir) = h := h XOR (h shifted `shift` bits in `dir`); returns fresh h.
      // dir === "left" → i32.shl; dir === "right" → i32.shr_u (logical, unsigned).
      const hashLocal = allocateLocal(mod, binaryen.i32);
      const teeH = (v: number): number => mod.local.tee(hashLocal, v, binaryen.i32);
      const getH = (): number => mod.local.get(hashLocal, binaryen.i32);
      const shiftLeft = (bits: number): number =>
        teeH(mod.i32.xor(getH(), mod.i32.shl(getH(), mod.i32.const(bits))));
      const shiftRight = (bits: number): number =>
        teeH(mod.i32.xor(getH(), mod.i32.shr_u(getH(), mod.i32.const(bits))));
      return mod.block(
        null,
        [
          // Load slot into local: h = memory[slotOffset]
          mod.local.set(hashLocal, mod.i32.load(slotOffset, BYTES_PER_I32, mod.i32.const(0))),
          // Three xorshift32 rounds (Marsaglia's canonical 13, 17, 5).
          mod.drop(shiftLeft(13)),
          mod.drop(shiftRight(17)),
          mod.drop(shiftLeft(5)),
          // Store back: memory[slotOffset] = h
          mod.i32.store(slotOffset, BYTES_PER_I32, mod.i32.const(0), getH()),
          // Return: normalize the top 24 bits, `(h >> 8) * 2^-23`, giving
          // [-1, 1 - 2^-23] — the documented `[-1, 1)`.
          //
          // Not `convert_s.i32(h) * 2^-31`: f32 carries a 24-bit significand, so
          // converting 0x7fffffff rounds it UP to 2147483648 and the product is
          // exactly 1, breaking the exclusive upper bound (xorshift32 visits every
          // non-zero state, so every seed reaches it). Taking 24 bits up front is
          // exact — those are the only bits an f32 could keep anyway.
          mod.f32.mul(
            mod.f32.convert_s.i32(mod.i32.shr_s(getH(), mod.i32.const(8))),
            mod.f32.const(1 / 8388608),
          ),
        ],
        binaryen.f32,
      );
    }
    case "bufferRead": {
      const base = layout.regions.buffers.slots[node.name];
      if (base === undefined) {
        throw new Error(`unknown buffer: ${node.name}`);
      }
      const ptr = bufferElementPtr(
        mod,
        base,
        node.elementType,
        clampBufferIndex(
          mod,
          binaryen,
          emitExpression(node.index, layout, mod, binaryen),
          layout.regions.buffers.lengths[node.name]!,
        ),
      );
      return emitBufferLoad(mod, node.elementType, ptr);
    }
    case "bufferReadInterpolated":
      return emitBufferReadInterpolated(node, layout, mod, binaryen);
    case "payloadFieldRead":
      return emitPayloadFieldRead(node, layout, mod, binaryen);
    case "payloadFieldLength":
      return emitPayloadFieldLength(node, layout, mod, binaryen);
    // SIMD lane extraction = f32x4.extract_lane (= constant lane index).
    case "vecLane":
      return mod.f32x4.extract_lane(emitVec(node.value, layout, mod, binaryen), node.index);
    // sumLanes = hold vec in a v128 local, then extract + add the 4 lanes (= §7).
    case "vecSumLanes": {
      const vectorLocal = allocateLocal(mod, binaryen.v128);
      const lane = (idx: number): number =>
        mod.f32x4.extract_lane(mod.local.get(vectorLocal, binaryen.v128), idx);
      return mod.block(
        null,
        [
          mod.local.set(vectorLocal, emitVec(node.value, layout, mod, binaryen)),
          mod.f32.add(mod.f32.add(lane(0), lane(1)), mod.f32.add(lane(2), lane(3))),
        ],
        binaryen.f32,
      );
    }
    // A vec-producing node does not appear in scalar position (= consumed via emitVec).
    case "vecConst":
    case "vecSplat":
    case "vecAdd":
    case "vecSub":
    case "vecMul":
    case "vecDiv":
    case "bufferLoadVec":
      throw new Error(`f32x4 node '${node.kind}' cannot appear in scalar position`);
    case "audioInRead": {
      const portBase = layout.regions.ioScratch.inputs[node.portName];
      if (portBase === undefined) {
        throw new Error(`unknown audioInput port: ${node.portName}`);
      }
      const channelBase = portBase + node.channel * channelStrideBytes(layout);
      return mod.f32.load(
        0,
        BYTES_PER_F32,
        sampleOffsetPtr(node.offset, channelBase, layout, mod, binaryen),
      );
    }
    case "paramAt": {
      const paramBase = layout.regions.ioScratch.params[node.paramName];
      if (paramBase === undefined) {
        throw new Error(`unknown param: ${node.paramName}`);
      }
      return mod.f32.load(
        0,
        BYTES_PER_F32,
        sampleOffsetPtr(node.offset, paramBase, layout, mod, binaryen),
      );
    }
    case "stateLoad": {
      const slotOffset = layout.regions.states.slots[node.name];
      if (slotOffset === undefined) {
        throw new Error(`unknown state slot: ${node.name}`);
      }
      const ptr = mod.i32.const(slotOffset);
      switch (node.type) {
        case "f32":
          return mod.f32.load(0, BYTES_PER_F32, ptr);
        case "f64":
          return mod.f64.load(0, BYTES_PER_F64, ptr);
        case "i32":
          return mod.i32.load(0, BYTES_PER_I32, ptr);
        case "i64":
          return mod.i64.load(0, BYTES_PER_I64, ptr);
        case "bool":
          // bool has the internal i32 representation (= 0 / 1) and is used by the
          // caller via `select` / `lt` etc. (= matches Q42 + the sub-phase 7.4
          // SAB publish path).
          return mod.i32.load(0, BYTES_PER_I32, ptr);
      }
    }
    case "messageFieldRead": {
      const slot = layout.regions.messageRings.slots[node.name];
      /* v8 ignore next 3 — the slot is already checked in emitMessageOnReceive =
         unreachable defensive guard */
      if (slot === undefined) {
        throw new Error(`unknown message slot: ${node.name}`);
      }
      const field = slot.fields.find((f) => f.name === node.field);
      /* v8 ignore next 3 — the field name is already pushed to decl.fields via the
         capture proxy = unreachable defensive guard */
      if (field === undefined) {
        throw new Error(`unknown message field: ${node.name}.${node.field}`);
      }
      const ptr = mod.i32.add(
        mod.local.get(localsFor(mod).inputSlot!, binaryen.i32),
        mod.i32.const(field.offsetInSlot),
      );
      // An inbound scalar field is f32 on the wire (= a declared `number` keeps its
      // fractional value; a boolean is delivered as 0.0/1.0 and converts to bool at
      // its use site). bool fields that were sealed directly stay an i32 word.
      if (field.wireType === "f32") {
        return mod.f32.load(0, BYTES_PER_I32, ptr);
      }
      if (field.wireType === "i32" || field.wireType === "bool") {
        const word = mod.i32.load(0, BYTES_PER_I32, ptr);
        // A read captured as f32 before its field sealed to bool (`f32(on)`,
        // `bool(on)`, a forward) was built against an f32 value.
        return node.wireType === "f32" ? mod.f32.convert_s.i32(word) : word;
      }
      /* v8 ignore next 3 — inbound scalar fields seal to f32 / i32 / bool =
         unreachable defensive guard */
      throw new Error(
        `unworklet: unsupported event field wireType "${field.wireType}" (= inbound scalar fields support only f32 / i32 / bool)`,
      );
    }
    case "tempRef":
      // Read the per-read temp local (= issue #8). The matching `tempAssign`
      // ran earlier in statement order, so the local is already set.
      if (node.type === "f32x4") {
        throw new Error(`f32x4 node '${node.kind}' cannot appear in scalar position`);
      }
      return mod.local.get(node.tempId, binaryenTypeOf(node.type, binaryen));
    case "midiFieldRead":
      return emitMidiFieldRead(node, mod, binaryen);
    case "midiSysexLength":
      return emitMidiSysexLength(node, layout, mod, binaryen);
    case "audioOutWrite":
    case "forSample":
    case "forIndex":
    case "stateStore":
    case "eventEmitIf":
    case "messageOnReceive":
    case "bufferWrite":
    case "bufferCopyFrom":
    case "bufferStoreVec":
    case "everyNSamples":
    case "tempAssign":
    case "midiOnEvent":
    case "midiEmitIf":
    case "midiSysexCopy":
      throw new Error(`statement node '${node.kind}' cannot appear in expression position`);
  }
}

export function emitStatement(
  node: AstNode,
  layout: Layout,
  mod: BinaryenModule,
  binaryen: BinaryenAPI,
): number {
  return withLocalScope(mod, () => emitStatementInScope(node, layout, mod, binaryen));
}

function emitStatementInScope(
  node: AstNode,
  layout: Layout,
  mod: BinaryenModule,
  binaryen: BinaryenAPI,
): number {
  switch (node.kind) {
    case "stateStore": {
      const slotOffset = layout.regions.states.slots[node.name];
      if (slotOffset === undefined) {
        throw new Error(`unknown state slot: ${node.name}`);
      }
      const ptr = mod.i32.const(slotOffset);
      switch (node.type) {
        case "f32":
          return mod.f32.store(
            0,
            BYTES_PER_F32,
            ptr,
            emitSubnormalGuardF32(node.value, layout, mod, binaryen),
          );
        case "f64":
          return mod.f64.store(
            0,
            BYTES_PER_F64,
            ptr,
            emitSubnormalGuardF64(node.value, layout, mod, binaryen),
          );
        case "i32":
          return mod.i32.store(
            0,
            BYTES_PER_I32,
            ptr,
            emitExpression(node.value, layout, mod, binaryen),
          );
        case "i64":
          return mod.i64.store(
            0,
            BYTES_PER_I64,
            ptr,
            emitExpression(node.value, layout, mod, binaryen),
          );
        case "bool":
          // bool has the internal i32 representation (= store is also i32.store, no subnormal guard)
          return mod.i32.store(
            0,
            BYTES_PER_I32,
            ptr,
            emitExpression(node.value, layout, mod, binaryen),
          );
      }
    }
    case "audioOutWrite": {
      const valueLocal = allocateLocal(mod, binaryen.f32);
      const conditionLocal = allocateLocal(mod, binaryen.i32);
      const portBase = layout.regions.ioScratch.outputs[node.portName];
      if (portBase === undefined) {
        throw new Error(`unknown audioOutput port: ${node.portName}`);
      }
      const channelBase = portBase + node.channel * channelStrideBytes(layout);
      const ptr = sampleOffsetPtr(node.offset, channelBase, layout, mod, binaryen);
      // Non-finite scrub (issue #27): a NaN / ±Inf produced by user DSP
      // (0/0, x/0, a runaway accumulator) must not reach the output — Web
      // Audio propagates it as silence/clicks across the downstream graph.
      // Scrub to 0 and count into the exported `scrubbedSamples` global, so
      // the replacement is observable rather than silent. `v != v` catches
      // NaN; `|v| == +Inf` catches both infinities. The value is teed once;
      // the condition is held in a local shared by the counter bump and the
      // store's select (both select arms are local.get/const = eager-safe).
      const teedValue = mod.local.tee(
        valueLocal,
        emitExpression(node.value, layout, mod, binaryen),
        binaryen.f32,
      );
      const getValue = (): number => mod.local.get(valueLocal, binaryen.f32);
      const getCond = (): number => mod.local.get(conditionLocal, binaryen.i32);
      return mod.block(null, [
        mod.local.set(
          conditionLocal,
          mod.i32.or(
            mod.f32.ne(teedValue, getValue()),
            mod.f32.eq(mod.f32.abs(getValue()), mod.f32.const(Infinity)),
          ),
        ),
        mod.if(
          getCond(),
          mod.global.set(
            SCRUB_GLOBAL,
            mod.i32.add(mod.global.get(SCRUB_GLOBAL, binaryen.i32), mod.i32.const(1)),
          ),
        ),
        mod.f32.store(0, BYTES_PER_F32, ptr, mod.select(getCond(), mod.f32.const(0), getValue())),
      ]);
    }
    case "forSample":
      return emitCountedLoop(
        node.depth ?? 0,
        layoutRenderQuantum(layout),
        node.stride,
        node.body,
        layout,
        mod,
        binaryen,
      );
    case "forIndex":
      return emitCountedLoop(node.depth, node.count, 1, node.body, layout, mod, binaryen);
    case "bufferWrite": {
      const base = layout.regions.buffers.slots[node.name];
      if (base === undefined) {
        throw new Error(`unknown buffer: ${node.name}`);
      }
      const ptr = bufferElementPtr(
        mod,
        base,
        node.elementType,
        clampBufferIndex(
          mod,
          binaryen,
          emitExpression(node.index, layout, mod, binaryen),
          layout.regions.buffers.lengths[node.name]!,
        ),
      );
      return emitBufferStore(
        mod,
        binaryen,
        node.elementType,
        ptr,
        emitExpression(node.value, layout, mod, binaryen),
      );
    }
    case "bufferCopyFrom":
      return emitBufferCopyFrom(node, layout, mod, binaryen);
    case "bufferStoreVec": {
      const vectorLocal = allocateLocal(mod, binaryen.v128);
      const base = layout.regions.buffers.slots[node.name];
      /* v8 ignore next 3 — the buffer is declared = its slot is already pushed in layout = unreachable */
      if (base === undefined) {
        throw new Error(`unknown buffer: ${node.name}`);
      }
      // Offset saturates to [0, size-4] like the scalar buffer clamp (the
      // 16-byte store must land wholly inside the buffer).
      const addr = mod.i32.add(
        mod.i32.const(base),
        mod.i32.mul(
          clampBufferIndex(
            mod,
            binaryen,
            emitExpression(node.offset, layout, mod, binaryen),
            layout.regions.buffers.lengths[node.name]!,
            4,
          ),
          mod.i32.const(BYTES_PER_F32),
        ),
      );
      // Lane-wise subnormal flush, mirroring the scalar buffer-store guard:
      // hold the vec in a local once, zero every lane whose |value| is under
      // the threshold via bitselect (mask lanes are all-ones where true). The
      // local.set is a SEPARATE statement, not a tee inside the bitselect —
      // bitselect evaluates its value operand before its mask operand, so a
      // tee buried in the mask would let the value's local.get read the
      // local's stale contents (the same eager-evaluation pitfall the scalar
      // guard documents).
      const getVec = (): number => mod.local.get(vectorLocal, binaryen.v128);
      const mask = mod.f32x4.lt(
        mod.f32x4.abs(getVec()),
        mod.f32x4.splat(mod.f32.const(SUBNORMAL_THRESHOLD)),
      );
      const flushed = mod.v128.bitselect(mod.f32x4.splat(mod.f32.const(0)), getVec(), mask);
      return mod.block(null, [
        mod.local.set(vectorLocal, emitVec(node.value, layout, mod, binaryen)),
        mod.v128.store(0, BYTES_PER_F32, addr, flushed),
      ]);
    }
    case "everyNSamples": {
      const counterOffset = layout.regions.everyNSamplesCounters.slots[node.counterId];
      /* v8 ignore next 3 — counterId is numbered at capture + its slot is reserved by layout = unreachable */
      if (counterOffset === undefined) {
        throw new Error(`unworklet: missing everyNSamples counter slot ${node.counterId}`);
      }
      const reset = everyNResetWords(node.divisor, node.stride);
      const loadWord = (index: number): number =>
        mod.i32.load(0, BYTES_PER_I32, mod.i32.const(counterOffset + index * BYTES_PER_I32));
      const storeWord = (index: number, value: number): number =>
        mod.i32.store(
          0,
          BYTES_PER_I32,
          mod.i32.const(counterOffset + index * BYTES_PER_I32),
          value,
        );
      const decrement = (index: number): number => {
        const statements: number[] = [];
        if (index + 1 < reset.length) {
          statements.push(mod.if(mod.i32.eqz(loadWord(index)), decrement(index + 1)));
        }
        statements.push(storeWord(index, mod.i32.sub(loadWord(index), mod.i32.const(1))));
        return mod.block(null, statements);
      };
      const nonzero = reset.map((_, index) => loadWord(index)).reduce((a, b) => mod.i32.or(a, b));
      return mod.if(
        mod.i32.eqz(nonzero),
        mod.block(null, [
          ...node.body.map((s) => emitStatement(s, layout, mod, binaryen)),
          ...reset.map((word, index) => storeWord(index, mod.i32.const(word))),
        ]),
        decrement(0),
      );
    }
    case "eventEmitIf":
      return emitEventEmitIf(node, layout, mod, binaryen);
    /* v8 ignore next 2 — messageOnReceive is reordered at the emit top level and
       calls emitMessageOnReceive directly = never reached via emitStatement */
    case "messageOnReceive":
      return emitMessageOnReceive(node, layout, mod, binaryen);
    case "tempAssign":
      // Evaluate a mutable read once into its per-read local (= issue #8).
      return mod.local.set(
        node.tempId,
        node.valueType === "f32x4"
          ? emitVec(node.value, layout, mod, binaryen)
          : emitExpression(node.value, layout, mod, binaryen),
      );
    case "midiEmitIf":
      return emitMidiEmitIf(node, layout, mod, binaryen);
    case "midiSysexCopy":
      return emitMidiSysexCopy(node, layout, mod, binaryen);
    /* v8 ignore next 3 — midiOnEvent is reordered per port at the emit top level and
       calls emitMidiInputDrain directly = never reached via emitStatement */
    case "midiOnEvent":
      return emitMidiInputDrain(node.port, [node], layout, mod, binaryen);
    default:
      throw new Error(`expression node '${node.kind}' cannot appear in statement position`);
  }
}

/**
 * Subnormal guard emit (= the WASM IR for `|v| < 1e-30 ? 0 : v`, Q21).
 * Automatically inlined by f32 / f64 `state.store(v)`.
 *
 * In the form `block(name, [local.set(v), expression_using_local.get], type)`, v
 * is evaluated once and stored in a local, then the subsequent expression
 * references `local.get` twice (= once in the abs / lt condition, once in the
 * select else). The naive "emit v twice" path became a trigger for binaryen to
 * produce NaN "in the context of an audioInRead after forSample" (= measured),
 * and was resolved by refactoring to a single-evaluation-via-local path.
 */
/**
 * Wrap an already-emitted f32 value expression in the subnormal flush.
 *
 * WASM `select` is eager evaluation = it evaluates all 3 arguments before
 * choosing. This triggered a pitfall where the `local.get` inside ifFalse was
 * "evaluated before `local.tee`" and picked up the local's initial value 0
 * (= measured). `if-else` is lazy evaluation = the condition runs `local.tee`
 * first, then only one of then / else is evaluated = the else-side `local.get`
 * runs only after the local is guaranteed to hold v.
 */
function subnormalGuardF32Expr(mod: BinaryenModule, binaryen: BinaryenAPI, v: number): number {
  const valueLocal = allocateLocal(mod, binaryen.f32);
  const teed = mod.local.tee(valueLocal, v, binaryen.f32);
  return mod.if(
    mod.f32.lt(mod.f32.abs(teed), mod.f32.const(SUBNORMAL_THRESHOLD)),
    mod.f32.const(0),
    mod.local.get(valueLocal, binaryen.f32),
  );
}

function subnormalGuardF64Expr(mod: BinaryenModule, binaryen: BinaryenAPI, v: number): number {
  const valueLocal = allocateLocal(mod, binaryen.f64);
  const teed = mod.local.tee(valueLocal, v, binaryen.f64);
  return mod.if(
    mod.f64.lt(mod.f64.abs(teed), mod.f64.const(SUBNORMAL_THRESHOLD)),
    mod.f64.const(0),
    mod.local.get(valueLocal, binaryen.f64),
  );
}

function emitSubnormalGuardF32(
  valueNode: AstNode,
  layout: Layout,
  mod: BinaryenModule,
  binaryen: BinaryenAPI,
): number {
  return subnormalGuardF32Expr(mod, binaryen, emitExpression(valueNode, layout, mod, binaryen));
}

function emitSubnormalGuardF64(
  valueNode: AstNode,
  layout: Layout,
  mod: BinaryenModule,
  binaryen: BinaryenAPI,
): number {
  return subnormalGuardF64Expr(mod, binaryen, emitExpression(valueNode, layout, mod, binaryen));
}

const EVENT_HEADER_BYTES = 12;
const EVENT_HEAD_OFFSET = 0;
const EVENT_TAIL_OFFSET = 4;
const EVENT_OVERFLOW_OFFSET = 8;

/**
 * `event.emitIf` WASM emit (= sub-phase 7.6 commit 4, `02-messaging.md` §4 + §5.1).
 *
 * The fire path, when cond is truthy:
 * 1. load head once
 * 2. overflow check (= head + 1 - tail >= capacity) → drop-oldest:
 *    overflowCount += 1 + tail += 1
 * 3. compute slot ptr = base + 12 + (head % capacity) × slotSize once + hold it
 *    in an operation-owned local
 * 4. store atSample + each field into the slot (= matching the per-field offset /
 *    wireType of layout.regions.eventRings.slots[name].fields)
 * 5. store head += 1
 *
 * SAB Atomics are reflected in the worklet template (= commit 5); here it is just
 * plain memory.load / store.
 */
function emitEventEmitIf(
  node: AstNode & { kind: "eventEmitIf" },
  layout: Layout,
  mod: BinaryenModule,
  binaryen: BinaryenAPI,
): number {
  const headLocal = allocateLocal(mod, binaryen.i32);
  const slotLocal = allocateLocal(mod, binaryen.i32);
  const slot = layout.regions.eventRings.slots[node.name];
  if (slot === undefined) {
    throw new Error(`unknown event slot: ${node.name}`);
  }
  const ringBase = slot.base;
  const capacity = slot.capacity;
  const slotSize = slot.slotSize;
  const slotsBase = ringBase + EVENT_HEADER_BYTES;

  // value lookup helper (= AST field value AST → WASM expr), emitted matching the
  // layout fields (= atSample first, then payload order)
  const fieldValueByName = new Map<string, AstNode>([
    ["atSample", node.atSample],
    ...node.fields.map((f) => [f.name, f.value] as const),
  ]);
  // Emit metadata for typed-array fields (§4.3) (= bufferName + length + elementType).
  const emitFieldByName = new Map(node.fields.map((f) => [f.name, f] as const));

  // overflow check + drop-oldest (= ring full = when distance head - tail >=
  // capacity it is already filled = the next emit overwrites the oldest slot =
  // drop-oldest).
  // Variant B rule (= `02-messaging.md` §5.1): reflects "capacity = how many can
  // be filled" directly from the user's viewpoint, and because head / tail are
  // held as monotonically increasing i32, the textbook ring-buffer convention of
  // "leave one extra slot empty" is unnecessary.
  const overflowBlock = mod.if(
    mod.i32.ge_s(
      mod.i32.sub(
        mod.local.get(headLocal, binaryen.i32),
        mod.i32.load(0, BYTES_PER_I32, mod.i32.const(ringBase + EVENT_TAIL_OFFSET)),
      ),
      mod.i32.const(capacity),
    ),
    mod.block(null, [
      mod.i32.store(
        0,
        BYTES_PER_I32,
        mod.i32.const(ringBase + EVENT_OVERFLOW_OFFSET),
        mod.i32.add(
          mod.i32.load(0, BYTES_PER_I32, mod.i32.const(ringBase + EVENT_OVERFLOW_OFFSET)),
          mod.i32.const(1),
        ),
      ),
      mod.i32.store(
        0,
        BYTES_PER_I32,
        mod.i32.const(ringBase + EVENT_TAIL_OFFSET),
        mod.i32.add(
          mod.i32.load(0, BYTES_PER_I32, mod.i32.const(ringBase + EVENT_TAIL_OFFSET)),
          mod.i32.const(1),
        ),
      ),
    ]),
  );

  // slot ptr = slotsBase + (head % capacity) × slotSize, computed once + held in a local
  const slotPtrTee = mod.local.tee(
    slotLocal,
    mod.i32.add(
      mod.i32.const(slotsBase),
      mod.i32.mul(
        mod.i32.rem_u(mod.local.get(headLocal, binaryen.i32), mod.i32.const(capacity)),
        mod.i32.const(slotSize),
      ),
    ),
    binaryen.i32,
  );

  // The store statement for each field (= in layout.fields order)
  const fieldStores: number[] = [];
  for (let idx = 0; idx < slot.fields.length; idx++) {
    const field = slot.fields[idx]!;
    const valueAst = fieldValueByName.get(field.name);
    /* v8 ignore next 3 — ruled out by the seal of the first emit at the capture
       stage + the field-set consistency check of subsequent emits = structurally
       unreachable defensive guard */
    if (valueAst === undefined) {
      throw new Error(`event "${node.name}" missing AST for field "${field.name}"`);
    }
    // typed-array field (§4.3 worklet→main) = memory.copy the buffer's content
    // into the event content region + store [payloadLen, payloadOffset] into the
    // slot. payloadOffset = (head % capacity) × chunkBytes (= the fixed per-slot
    // chunk, chunkBytes = content.capacity / ring capacity = perPayload). Because
    // main drains all at once after the render, content must be held separately
    // per slot. copyBytes = min(length × sizeof, chunkBytes). Since atSample is
    // always idx 0, a typed-array field is idx ≥ 1 = after slotPtrTee =
    // slotLocal is already fixed.
    if (field.payloadElementType !== undefined) {
      const emitField = emitFieldByName.get(field.name);
      const content = layout.regions.payloadContent.eventSlots[node.name];
      const bufferBase =
        emitField?.bufferName !== undefined
          ? layout.regions.buffers.slots[emitField.bufferName]
          : undefined;
      /* v8 ignore next 6 — a typed-array emit field is pushed in declarations with
         bufferName + length + payloadContent all present = structurally unreachable guard */
      if (
        emitField?.length === undefined ||
        emitField.bufferSize === undefined ||
        content === undefined ||
        bufferBase === undefined
      ) {
        throw new Error(`event "${node.name}" typed-array field "${field.name}" missing emit meta`);
      }
      const elemBytes = BUFFER_ELEMENT_BYTES_EMIT[field.payloadElementType];
      const chunkBytes = Math.floor(content.capacity / content.chunks);
      // Copy upper bound = the smaller of the chunk and the source buffer. Without
      // this, when length exceeds the buffer size (= author misspecification),
      // memory.copy would read past the buffer.<T> region into adjacent linear
      // memory and publish those bytes to main (= memory disclosure).
      const bufferBytes = emitField.bufferSize * elemBytes;
      const copyCap = Math.min(chunkBytes, bufferBytes);
      const slotFieldPtr = (): number =>
        mod.i32.add(mod.local.get(slotLocal, binaryen.i32), mod.i32.const(field.offsetInSlot));
      const payloadOffset = (): number =>
        mod.i32.mul(
          mod.i32.rem_u(mod.local.get(headLocal, binaryen.i32), mod.i32.const(content.chunks)),
          mod.i32.const(chunkBytes),
        );
      const lengthBytes = (): number =>
        mod.i32.mul(
          emitExpression(emitField.length!, layout, mod, binaryen),
          mod.i32.const(elemBytes),
        );
      // copyBytes = min(length × sizeof, copyCap). With an unsigned comparison, a
      // negative length becomes a huge unsigned value and rounds down to copyCap
      // (= stays within [0, copyCap], so no OOB read).
      const copyBytes = (): number =>
        mod.select(
          mod.i32.lt_u(lengthBytes(), mod.i32.const(copyCap)),
          lengthBytes(),
          mod.i32.const(copyCap),
        );
      fieldStores.push(
        mod.block(null, [
          mod.i32.store(0, BYTES_PER_I32, slotFieldPtr(), copyBytes()), // payloadLen
          mod.i32.store(
            0,
            BYTES_PER_I32,
            mod.i32.add(slotFieldPtr(), mod.i32.const(4)),
            payloadOffset(),
          ), // payloadOffset
          mod.memory.copy(
            mod.i32.add(mod.i32.const(content.base), payloadOffset()),
            mod.i32.const(bufferBase),
            copyBytes(),
          ),
        ]),
      );
      continue;
    }
    const ptr =
      idx === 0
        ? slotPtrTee // hold in the local at the first store
        : mod.i32.add(mod.local.get(slotLocal, binaryen.i32), mod.i32.const(field.offsetInSlot));
    const valueExpr = emitExpression(valueAst, layout, mod, binaryen);
    switch (field.wireType) {
      case "f32":
        fieldStores.push(mod.f32.store(0, BYTES_PER_F32, ptr, valueExpr));
        break;
      case "f64":
        fieldStores.push(mod.f64.store(0, BYTES_PER_F64, ptr, valueExpr));
        break;
      case "i32":
      case "bool":
        fieldStores.push(mod.i32.store(0, BYTES_PER_I32, ptr, valueExpr));
        break;
      case "i64":
        fieldStores.push(mod.i64.store(0, BYTES_PER_I64, ptr, valueExpr));
        break;
    }
  }

  // fire body: head load + overflow check + slot fill + head += 1
  const fireBlock = mod.block(null, [
    mod.local.set(
      headLocal,
      mod.i32.load(0, BYTES_PER_I32, mod.i32.const(ringBase + EVENT_HEAD_OFFSET)),
    ),
    overflowBlock,
    ...fieldStores,
    mod.i32.store(
      0,
      BYTES_PER_I32,
      mod.i32.const(ringBase + EVENT_HEAD_OFFSET),
      mod.i32.add(mod.local.get(headLocal, binaryen.i32), mod.i32.const(1)),
    ),
  ]);

  return mod.if(emitExpression(node.cond, layout, mod, binaryen), fireBlock);
}

/**
 * `message.onReceive` drain emit (= sub-phase 7.7c, `02-messaging.md` §5.3).
 *
 * At the start of each quantum, drain the relevant ring (= walk tail → head and
 * run the handler body at each slot). At the end of the drain, commit tail to
 * head (= fully consume, within one quantum, every slot that main pushed via
 * Atomics.store(head)).
 *
 * Loop form:
 *   $tail = load(base + 4)
 *   $head = load(base + 0)
 *   block break
 *     loop continue
 *       if ($tail == $head) br break
 *       $slot_ptr = base + 12 + ($tail % capacity) × slotSize
 *       <handler body>  (messageFieldRead is at $slot_ptr + field.offsetInSlot)
 *       $tail += 1
 *       br continue
 *   store(base + 4, $tail)
 */
function emitMessageOnReceive(
  node: AstNode & { kind: "messageOnReceive" },
  layout: Layout,
  mod: BinaryenModule,
  binaryen: BinaryenAPI,
): number {
  const headLocal = allocateLocal(mod, binaryen.i32);
  const slotLocal = allocateLocal(mod, binaryen.i32);
  const tailLocal = allocateLocal(mod, binaryen.i32);
  const slot = layout.regions.messageRings.slots[node.name];
  if (slot === undefined) {
    throw new Error(`unknown message slot: ${node.name}`);
  }
  const ringBase = slot.base;
  const capacity = slot.capacity;
  const slotSize = slot.slotSize;
  const slotsBase = ringBase + EVENT_HEADER_BYTES;
  const HEAD_OFFSET = 0;
  const TAIL_OFFSET = 4;

  // handler body emit (= messageFieldRead resolves via $slot_ptr through the
  // existing emit path).
  const locals = localsFor(mod);
  const enclosingInputSlot = locals.inputSlot;
  locals.inputSlot = slotLocal;
  const bodyEmits = node.body.map((s) => emitStatement(s, layout, mod, binaryen));
  locals.inputSlot = enclosingInputSlot;

  return mod.block(null, [
    mod.local.set(tailLocal, mod.i32.load(0, BYTES_PER_I32, mod.i32.const(ringBase + TAIL_OFFSET))),
    mod.local.set(headLocal, mod.i32.load(0, BYTES_PER_I32, mod.i32.const(ringBase + HEAD_OFFSET))),
    mod.block("break", [
      mod.loop(
        "continue",
        mod.block(null, [
          mod.br_if(
            "break",
            mod.i32.eq(
              mod.local.get(tailLocal, binaryen.i32),
              mod.local.get(headLocal, binaryen.i32),
            ),
          ),
          mod.local.set(
            slotLocal,
            mod.i32.add(
              mod.i32.const(slotsBase),
              slotSize === 0
                ? mod.i32.const(0)
                : mod.i32.mul(
                    mod.i32.rem_u(mod.local.get(tailLocal, binaryen.i32), mod.i32.const(capacity)),
                    mod.i32.const(slotSize),
                  ),
            ),
          ),
          ...bodyEmits,
          mod.local.set(
            tailLocal,
            mod.i32.add(mod.local.get(tailLocal, binaryen.i32), mod.i32.const(1)),
          ),
          mod.br("continue"),
        ]),
      ),
    ]),
    mod.i32.store(
      0,
      BYTES_PER_I32,
      mod.i32.const(ringBase + TAIL_OFFSET),
      mod.local.get(tailLocal, binaryen.i32),
    ),
  ]);
}

// ─────────────────────────────────────────────────────────────────────────
// MIDI (`11-midi.md` §4). 8-byte slot [status, data1, data2, _pad, atSample:u32].
// inbound = at the block boundary, drain the port's ring + dispatch by type on
// the status high nibble.
// outbound = `emitIf` encodes semantic args → wire bytes and pushes to the ring.
// ─────────────────────────────────────────────────────────────────────────

const MIDI_SLOT_BYTES_EMIT = 8;
const MIDI_HEADER_BYTES_EMIT = 12;
const MIDI_TAIL_OFFSET = 4;
const MIDI_OVERFLOW_OFFSET = 8;

/** The status high nibble of a channel-voice event (= `11-midi.md` §4.1). */
const MIDI_STATUS_NIBBLE: Partial<Record<string, number>> = {
  noteOff: 0x80,
  noteOn: 0x90,
  aftertouch: 0xa0,
  cc: 0xb0,
  programChange: 0xc0,
  channelPressure: 0xd0,
  pitchBend: 0xe0,
};

/** `midiFieldRead` (= decode drain-slot bytes, via slotLocal). */
function emitMidiFieldRead(
  field: AstNode & { kind: "midiFieldRead" },
  mod: BinaryenModule,
  binaryen: BinaryenAPI,
): number {
  const ptr = (): number => mod.local.get(localsFor(mod).inputSlot!, binaryen.i32);
  switch (field.field) {
    case "status":
      return mod.i32.load8_u(0, 1, ptr());
    case "channel":
      return mod.i32.and(mod.i32.load8_u(0, 1, ptr()), mod.i32.const(0x0f));
    case "data1":
      return mod.i32.load8_u(1, 1, ptr());
    case "data2":
      return mod.i32.load8_u(2, 1, ptr());
    case "atSample":
      return mod.i32.load(4, BYTES_PER_I32, ptr());
    case "pitchBend14":
      // value = data1 | (data2 << 7) (= 14-bit, `11-midi.md` §4.1).
      return mod.i32.or(
        mod.i32.load8_u(1, 1, ptr()),
        mod.i32.shl(mod.i32.load8_u(2, 1, ptr()), mod.i32.const(7)),
      );
  }
}

/**
 * Address of the current inbound drain slot's sysex content chunk (`11-midi.md`
 * §4.3): `contentBase + chunkIdx × perChunk`, where `chunkIdx` = the slot's
 * little-endian u16 at slot offset 1. The chunk is `[length:u32, bytes...]`.
 */
function sysexContentChunkPtr(
  port: string,
  layout: Layout,
  mod: BinaryenModule,
  binaryen: BinaryenAPI,
): number {
  const region = layout.regions.sysexContent.slots[port];
  /* v8 ignore next 2 — a port that uses sysex has its content region reserved by layout */
  if (region === undefined)
    throw new Error(`unworklet: midiInput "${port}" has no sysex content region`);
  return mod.i32.add(
    mod.i32.const(region.base),
    mod.i32.mul(
      mod.i32.load16_u(1, 1, mod.local.get(localsFor(mod).inputSlot!, binaryen.i32)),
      mod.i32.const(region.perChunk),
    ),
  );
}

/** `midiSysexLength` = inbound sysex content-chunk length (= `[length:u32]` head). */
function emitMidiSysexLength(
  node: AstNode & { kind: "midiSysexLength" },
  layout: Layout,
  mod: BinaryenModule,
  binaryen: BinaryenAPI,
): number {
  return mod.i32.load(0, BYTES_PER_I32, sysexContentChunkPtr(node.port, layout, mod, binaryen));
}

/** `midiSysexCopy` = bulk copy inbound sysex content chunk → a buffer.u8 (= §2.5). */
function emitMidiSysexCopy(
  node: AstNode & { kind: "midiSysexCopy" },
  layout: Layout,
  mod: BinaryenModule,
  binaryen: BinaryenAPI,
): number {
  const chunkLocal = allocateLocal(mod, binaryen.i32);
  const bufferBase = layout.regions.buffers.slots[node.bufferName];
  /* v8 ignore next 2 — the buffer is reserved by layout */
  if (bufferBase === undefined) throw new Error(`unknown buffer: ${node.bufferName}`);
  const chunkPtr = sysexContentChunkPtr(node.port, layout, mod, binaryen);
  // copy min(contentLength, bufferSize) bytes from chunk+4 (= after the length
  // header) into the buffer. Use chunkLocal as the chunk-ptr scratch so
  // the length re-read and the copy address agree.
  return mod.block(null, [
    mod.local.set(chunkLocal, chunkPtr),
    mod.memory.copy(
      mod.i32.const(bufferBase),
      mod.i32.add(mod.local.get(chunkLocal, binaryen.i32), mod.i32.const(4)),
      // [0, bufferSize] clamp — the chunk-header length is our own write, but
      // memory.copy reads the size unsigned, so a corrupted/negative header
      // must clamp rather than turn into a ~4 GiB copy (OOB trap).
      clampLenI32(
        mod,
        binaryen,
        mod.i32.load(0, BYTES_PER_I32, mod.local.get(chunkLocal, binaryen.i32)),
        node.bufferSize,
      ),
    ),
  ]);
}

/** `min` of two i32 expressions (each evaluated once). */
function minI32(mod: BinaryenModule, a: number, b: number): number {
  return mod.select(mod.i32.lt_s(a, b), a, b);
}

/**
 * Clamp an i32 byte-length expression to `[0, cap]`. `memory.copy` reads its
 * size operand as UNSIGNED, so a runtime-negative length (a user-computed
 * `length` gone wrong) would otherwise become a ~4 GiB copy — an OOB trap that
 * latches permanent silence.
 */
function clampLenI32(
  mod: BinaryenModule,
  binaryen: BinaryenAPI,
  lenExpr: number,
  cap: number,
): number {
  const lengthLocal = allocateLocal(mod, binaryen.i32);
  const len = (): number => mod.local.get(lengthLocal, binaryen.i32);
  return mod.block(
    null,
    [
      mod.local.set(lengthLocal, minI32(mod, lenExpr, mod.i32.const(cap))),
      mod.select(mod.i32.lt_s(len(), mod.i32.const(0)), mod.i32.const(0), len()),
    ],
    binaryen.i32,
  );
}

/**
 * Drain one `midiInput` port at the block boundary (Q38-b): walk tail→head,
 * and for each registered handler emit `if (status matches eventType) { body }`
 * (registration order, Q38-c). Handler `midiFieldRead` nodes resolve against
 * the slot pointer reserved for this input handler.
 */
function emitMidiInputDrain(
  port: string,
  handlers: ReadonlyArray<AstNode & { kind: "midiOnEvent" }>,
  layout: Layout,
  mod: BinaryenModule,
  binaryen: BinaryenAPI,
): number {
  const slotLocal = allocateLocal(mod, binaryen.i32);
  const tailLocal = allocateLocal(mod, binaryen.i32);
  const slot = layout.regions.midiRings.slots[port];
  /* v8 ignore next 2 — a midiInput port is always pushed by layout = unreachable */
  if (slot === undefined) throw new Error(`unknown midiInput port: ${port}`);
  const ringBase = slot.base;
  const capacity = slot.capacity;
  const slotsBase = ringBase + MIDI_HEADER_BYTES_EMIT;
  const status = (): number => mod.i32.load8_u(0, 1, mod.local.get(slotLocal, binaryen.i32));

  // status byte → event-type predicate. channel-voice = high-nibble match,
  // systemRealtime = 0xF8..0xFF (= status & 0xF8 == 0xF8).
  const predicate = (eventType: string): number => {
    if (eventType === "sysex") {
      return mod.i32.eq(status(), mod.i32.const(0xf0));
    }
    if (eventType === "systemRealtime") {
      return mod.i32.eq(mod.i32.and(status(), mod.i32.const(0xf8)), mod.i32.const(0xf8));
    }
    const nibble = MIDI_STATUS_NIBBLE[eventType]!;
    return mod.i32.eq(mod.i32.and(status(), mod.i32.const(0xf0)), mod.i32.const(nibble));
  };

  const locals = localsFor(mod);
  const enclosingInputSlot = locals.inputSlot;
  locals.inputSlot = slotLocal;
  const dispatch: number[] = [];
  for (const h of handlers) {
    const body = h.body.map((s) => emitStatement(s, layout, mod, binaryen));
    dispatch.push(
      mod.if(predicate(h.eventType), mod.block(null, body.length > 0 ? body : [mod.nop()])),
    );
  }

  locals.inputSlot = enclosingInputSlot;
  return mod.block(null, [
    mod.local.set(
      tailLocal,
      mod.i32.load(0, BYTES_PER_I32, mod.i32.const(ringBase + MIDI_TAIL_OFFSET)),
    ),
    mod.block("break", [
      mod.loop(
        "continue",
        mod.block(null, [
          mod.br_if(
            "break",
            mod.i32.eq(
              mod.local.get(tailLocal, binaryen.i32),
              mod.i32.load(0, BYTES_PER_I32, mod.i32.const(ringBase)),
            ),
          ),
          mod.local.set(
            slotLocal,
            mod.i32.add(
              mod.i32.const(slotsBase),
              mod.i32.mul(
                mod.i32.rem_u(mod.local.get(tailLocal, binaryen.i32), mod.i32.const(capacity)),
                mod.i32.const(MIDI_SLOT_BYTES_EMIT),
              ),
            ),
          ),
          ...dispatch,
          mod.local.set(
            tailLocal,
            mod.i32.add(mod.local.get(tailLocal, binaryen.i32), mod.i32.const(1)),
          ),
          mod.br("continue"),
        ]),
      ),
    ]),
    mod.i32.store(
      0,
      BYTES_PER_I32,
      mod.i32.const(ringBase + MIDI_TAIL_OFFSET),
      mod.local.get(tailLocal, binaryen.i32),
    ),
  ]);
}

/** Compute the [status, data1, data2] wire bytes for an outbound MIDI emit. */
function emitMidiWireBytes(
  node: AstNode & { kind: "midiEmitIf" },
  layout: Layout,
  mod: BinaryenModule,
  binaryen: BinaryenAPI,
): { status: number; data1: number; data2: number } {
  const ch = (): number =>
    mod.i32.and(emitExpression(node.channel!, layout, mod, binaryen), mod.i32.const(0x0f));
  const mask7 = (v: number): number => mod.i32.and(v, mod.i32.const(0x7f));
  const arg1 = (): number => emitExpression(node.arg1!, layout, mod, binaryen);
  const arg2 = (): number => emitExpression(node.arg2!, layout, mod, binaryen);
  if (node.eventType === "systemRealtime") {
    return {
      status: mod.i32.and(arg1(), mod.i32.const(0xff)),
      data1: mod.i32.const(0),
      data2: mod.i32.const(0),
    };
  }
  const nibble = MIDI_STATUS_NIBBLE[node.eventType]!;
  const status = mod.i32.or(mod.i32.const(nibble), ch());
  if (node.eventType === "pitchBend") {
    const value = arg1();
    // 14-bit value → data1 = value & 0x7F, data2 = (value >> 7) & 0x7F.
    return {
      status,
      data1: mod.i32.and(value, mod.i32.const(0x7f)),
      data2: mod.i32.and(mod.i32.shr_u(value, mod.i32.const(7)), mod.i32.const(0x7f)),
    };
  }
  return { status, data1: mask7(arg1()), data2: mask7(arg2()) };
}

/** `midiOutput().emitIf(cond, event)` = serialize into the output ring (drop-oldest). */
function emitMidiEmitIf(
  node: AstNode & { kind: "midiEmitIf" },
  layout: Layout,
  mod: BinaryenModule,
  binaryen: BinaryenAPI,
): number {
  const headLocal = allocateLocal(mod, binaryen.i32);
  const slotLocal = allocateLocal(mod, binaryen.i32);
  const slot = layout.regions.midiRings.slots[node.port];
  /* v8 ignore next 2 — a midiOutput port is always pushed by layout = unreachable */
  if (slot === undefined) throw new Error(`unknown midiOutput port: ${node.port}`);
  const ringBase = slot.base;
  const capacity = slot.capacity;
  const slotsBase = ringBase + MIDI_HEADER_BYTES_EMIT;

  const slotPtr = (): number => mod.local.get(slotLocal, binaryen.i32);
  const head = (): number => mod.local.get(headLocal, binaryen.i32);
  const atSample = emitExpression(node.atSample, layout, mod, binaryen);

  // Common prologue: load head, drop-oldest on overflow, compute the dest slot ptr.
  const prologue: number[] = [
    mod.local.set(headLocal, mod.i32.load(0, BYTES_PER_I32, mod.i32.const(ringBase))),
    mod.if(
      mod.i32.ge_s(
        mod.i32.sub(
          head(),
          mod.i32.load(0, BYTES_PER_I32, mod.i32.const(ringBase + MIDI_TAIL_OFFSET)),
        ),
        mod.i32.const(capacity),
      ),
      mod.block(null, [
        mod.i32.store(
          0,
          BYTES_PER_I32,
          mod.i32.const(ringBase + MIDI_OVERFLOW_OFFSET),
          mod.i32.add(
            mod.i32.load(0, BYTES_PER_I32, mod.i32.const(ringBase + MIDI_OVERFLOW_OFFSET)),
            mod.i32.const(1),
          ),
        ),
        mod.i32.store(
          0,
          BYTES_PER_I32,
          mod.i32.const(ringBase + MIDI_TAIL_OFFSET),
          mod.i32.add(
            mod.i32.load(0, BYTES_PER_I32, mod.i32.const(ringBase + MIDI_TAIL_OFFSET)),
            mod.i32.const(1),
          ),
        ),
      ]),
    ),
  ];

  const advanceHead = mod.i32.store(
    0,
    BYTES_PER_I32,
    mod.i32.const(ringBase),
    mod.i32.add(head(), mod.i32.const(1)),
  );

  /** Statements to run once the emit condition holds. */
  let guarded: number[];
  if (node.eventType === "sysex") {
    const sourceLocal = allocateLocal(mod, binaryen.i32);
    const lengthLocal = allocateLocal(mod, binaryen.i32);
    // Sysex: status=0xF0 + chunkIdx (= head % chunks) in data1; content chunk
    // `[length, bytes]` is copied from the buffer or the input handler slot.
    const region = layout.regions.sysexContent.slots[node.port];
    /* v8 ignore next 2 — a port that emits sysex has its content region reserved by layout */
    if (region === undefined)
      throw new Error(`unworklet: midiOutput "${node.port}" has no sysex content region`);
    // Cap the runtime length by the chunk body AND, for a buffer-sourced emit,
    // by the declared buffer size (a length past the buffer would copy the
    // neighboring region's bytes into the message). Both caps are build-time
    // constants; the [0, cap] clamp below handles runtime-negative lengths.
    const chunkBody = region.perChunk - 4;
    const maxBody =
      node.sysexBufferName !== undefined
        ? Math.min(chunkBody, layout.regions.buffers.lengths[node.sysexBufferName] ?? chunkBody)
        : chunkBody;
    const lengthExpr = node.sysexLength
      ? emitExpression(node.sysexLength, layout, mod, binaryen)
      : mod.i32.const(0);
    let srcSet: number;
    if (node.sysexBufferName !== undefined) {
      const bufferBase = layout.regions.buffers.slots[node.sysexBufferName]!;
      srcSet = mod.local.set(sourceLocal, mod.i32.const(bufferBase));
    } else {
      // thru: source = source port's current drain chunk + 4 (after length header).
      const srcRegion = layout.regions.sysexContent.slots[node.sysexSourcePort!]!;
      srcSet = mod.local.set(
        sourceLocal,
        mod.i32.add(
          mod.i32.add(
            mod.i32.const(srcRegion.base),
            mod.i32.mul(
              mod.i32.load16_u(1, 1, mod.local.get(localsFor(mod).inputSlot!, binaryen.i32)),
              mod.i32.const(srcRegion.perChunk),
            ),
          ),
          mod.i32.const(4),
        ),
      );
    }
    const chunkOffset = (): number =>
      mod.i32.mul(
        mod.i32.rem_u(head(), mod.i32.const(region.chunks)),
        mod.i32.const(region.perChunk),
      );
    const contentChunk = (): number => mod.i32.add(mod.i32.const(region.base), chunkOffset());
    const shipped = [
      mod.local.set(
        slotLocal,
        mod.i32.add(
          mod.i32.const(slotsBase),
          mod.i32.mul(
            mod.i32.rem_u(head(), mod.i32.const(capacity)),
            mod.i32.const(MIDI_SLOT_BYTES_EMIT),
          ),
        ),
      ),
      // content chunk = [length:u32, bytes...]
      mod.i32.store(0, BYTES_PER_I32, contentChunk(), mod.local.get(lengthLocal, binaryen.i32)),
      mod.memory.copy(
        mod.i32.add(contentChunk(), mod.i32.const(4)),
        mod.local.get(sourceLocal, binaryen.i32),
        mod.local.get(lengthLocal, binaryen.i32),
      ),
      // slot = [0xF0:u8, chunkIdx:u16, padding:u8, atSample:u32]
      mod.i32.store8(0, 1, slotPtr(), mod.i32.const(0xf0)),
      mod.i32.store16(1, 1, slotPtr(), mod.i32.rem_u(head(), mod.i32.const(region.chunks))),
      mod.i32.store8(3, 1, slotPtr(), mod.i32.const(0)),
      mod.i32.store(4, BYTES_PER_I32, slotPtr(), atSample),
      advanceHead,
    ];
    const len = (): number => mod.local.get(lengthLocal, binaryen.i32);
    // The message ships whole or not at all: a prefix that fits the chunk is a
    // sysex without its 0xF7 terminator, which the receiving device reads as a
    // different message. A length outside [0, maxBody] — including a
    // runtime-negative one, which `memory.copy` would read as a ~4 GiB size and
    // trap on — leaves the ring untouched (the drop-oldest prologue runs only
    // on the shipping path, so nothing is evicted for a message never written).
    guarded = [
      srcSet,
      mod.local.set(lengthLocal, lengthExpr),
      mod.if(
        mod.i32.and(
          mod.i32.ge_s(len(), mod.i32.const(0)),
          mod.i32.le_s(len(), mod.i32.const(maxBody)),
        ),
        mod.block(null, [...prologue, ...shipped]),
        mod.global.set(
          SYSEX_DROP_GLOBAL,
          mod.i32.add(mod.global.get(SYSEX_DROP_GLOBAL, binaryen.i32), mod.i32.const(1)),
        ),
      ),
    ];
  } else {
    const { status, data1, data2 } = emitMidiWireBytes(node, layout, mod, binaryen);
    const body = [
      mod.local.set(
        slotLocal,
        mod.i32.add(
          mod.i32.const(slotsBase),
          mod.i32.mul(
            mod.i32.rem_u(head(), mod.i32.const(capacity)),
            mod.i32.const(MIDI_SLOT_BYTES_EMIT),
          ),
        ),
      ),
      mod.i32.store8(0, 1, slotPtr(), status),
      mod.i32.store8(1, 1, slotPtr(), data1),
      mod.i32.store8(2, 1, slotPtr(), data2),
      mod.i32.store(4, BYTES_PER_I32, slotPtr(), atSample),
      advanceHead,
    ];
    guarded = [...prologue, ...body];
  }

  return mod.if(emitExpression(node.cond, layout, mod, binaryen), mod.block(null, guarded));
}

// ─────────────────────────────────────────────────────────────────────────
// Shared-function emit for the polynomial-approximation math primitives (= Q17,
// sin / cos / tan / tanh / exp / log, and pow built on exp): range reduction
// plus a short Taylor series.
// no-trap invariant: integer conversion uses trunc_s_sat (= saturating /
// non-trapping); reinterpret / nearest / convert are non-trapping to begin with.
// ─────────────────────────────────────────────────────────────────────────

const TRANSCENDENTAL_KINDS: ReadonlySet<string> = new Set([
  "sin",
  "cos",
  "tan",
  "tanh",
  "exp",
  "log",
  "pow",
]);

/** Walk the graph's AST and collect the transcendental kinds actually used. */
function collectUsedMathKinds(graph: CapturedGraph): Set<string> {
  const used = new Set<string>();
  // Reused DSL Nodes make the graph a DAG; walking it as a tree would visit a
  // node once per path to it.
  const visited = new Set<AstNode>();
  const visit = (node: AstNode): void => {
    if (visited.has(node)) return;
    visited.add(node);
    if (TRANSCENDENTAL_KINDS.has(node.kind)) used.add(node.kind);
    switch (node.kind) {
      case "mul":
      case "add":
      case "sub":
      case "div":
      case "mod":
      case "pow":
      case "max":
      case "min":
      case "eq":
      case "lt":
      case "gt":
      case "lte":
      case "gte":
      case "and":
      case "or":
        visit(node.lhs);
        visit(node.rhs);
        break;
      case "abs":
      case "neg":
      case "not":
      case "sqrt":
      case "floor":
      case "ceil":
      case "frac":
      case "sin":
      case "cos":
      case "tan":
      case "tanh":
      case "exp":
      case "log":
      case "convert":
        visit(node.value);
        break;
      case "clamp":
        visit(node.x);
        visit(node.lo);
        visit(node.hi);
        break;
      case "select":
        visit(node.cond);
        visit(node.ifTrue);
        visit(node.ifFalse);
        break;
      case "audioInRead":
      case "paramAt":
        visit(node.offset);
        break;
      case "audioOutWrite":
        visit(node.offset);
        visit(node.value);
        break;
      case "stateStore":
        visit(node.value);
        break;
      case "bufferRead":
        visit(node.index);
        break;
      case "bufferReadInterpolated":
        visit(node.pos);
        break;
      case "payloadFieldRead":
        visit(node.index);
        break;
      case "payloadFieldLength":
        break;
      case "bufferCopyFrom":
        // no child expression that contains a math function.
        break;
      case "vecConst":
        node.lanes.forEach(visit);
        break;
      case "vecSplat":
      case "vecLane":
      case "vecSumLanes":
        visit(node.value);
        break;
      case "vecAdd":
      case "vecSub":
      case "vecMul":
      case "vecDiv":
        visit(node.lhs);
        visit(node.rhs);
        break;
      case "bufferLoadVec":
        visit(node.offset);
        break;
      case "bufferStoreVec":
        visit(node.offset);
        visit(node.value);
        break;
      case "bufferWrite":
        visit(node.index);
        visit(node.value);
        break;
      case "forSample":
      case "forIndex":
      case "messageOnReceive":
      case "everyNSamples":
        node.body.forEach(visit);
        break;
      case "eventEmitIf":
        visit(node.cond);
        visit(node.atSample);
        node.fields.forEach((field) => {
          visit(field.value);
          if (field.length !== undefined) visit(field.length);
        });
        break;
      case "tempAssign":
        visit(node.value);
        break;
      case "midiOnEvent":
        node.body.forEach(visit);
        break;
      case "midiEmitIf":
        visit(node.cond);
        visit(node.atSample);
        if (node.channel !== undefined) visit(node.channel);
        if (node.arg1 !== undefined) visit(node.arg1);
        if (node.arg2 !== undefined) visit(node.arg2);
        if (node.sysexLength !== undefined) visit(node.sysexLength);
        break;
      case "literal":
      case "loopCounter":
      case "stateLoad":
      case "tempRef":
      case "midiFieldRead":
      case "midiSysexLength":
      case "midiSysexCopy":
      case "messageFieldRead":
      case "noiseSourceNext":
        break;
    }
  };
  graph.statements.forEach(visit);
  return used;
}

/**
 * Dependency expansion: tan calls sin and cos, and tanh / pow call exp (= derived
 * implementations). Include the required base functions in the used set too.
 */
function expandMathDeps(used: Set<string>): Set<string> {
  const out = new Set(used);
  if (out.has("tan")) {
    out.add("sin");
    out.add("cos");
  }
  if (out.has("tanh") || out.has("pow")) out.add("exp");
  return out;
}

/** Add the shared math functions to the module according to the used kinds (= in dependency order). */
function addMathFunctions(used: Set<string>, mod: BinaryenModule, binaryen: BinaryenAPI): void {
  const expanded = expandMathDeps(used);
  if (expanded.has("sin")) buildSinCosFn(mod, binaryen, "sin");
  if (expanded.has("cos")) buildSinCosFn(mod, binaryen, "cos");
  if (expanded.has("tan")) buildTanFn(mod, binaryen);
  if (expanded.has("exp")) buildExpFn(mod, binaryen);
  if (expanded.has("log")) buildLogFn(mod, binaryen);
  if (expanded.has("tanh")) buildTanhFn(mod, binaryen);
  if (expanded.has("pow")) buildPowFn(mod, binaryen);
}

const MATH_PI = Math.PI;

/**
 * `$unworklet_sin` / `$unworklet_cos`: sin of the angle a = x, or a = x + π/2
 * for cos. Range-reduce r = a - k·π with k = round(a/π), so r ∈ [-π/2, π/2]
 * and sin(a) = (-1)^k·sin(r), then evaluate sin(r) with the degree-9 odd Taylor
 * series in f32 (truncation error ≤ 3.6e-6, at |r| = π/2). The reduction runs in
 * f64: the rounding of π and of k·π grows with k, which in f32 would put sin(1e5)
 * 3e-3 off, while in f64 it stays within 3e-7 up to |x| = 1e9 (so the result is
 * within 4e-6 there). Beyond, it grows in proportion to |x| (1e-4 at 1e12) until
 * the result is meaningless past about 1e15. There the rounding of k·π can leave
 * r outside [-π/2, π/2], so r is clamped to it: the result stays within ±1.
 * locals: 0=x(param) / 1=a / 2=k / 3=r / 4=z(=r²).
 */
function buildSinCosFn(mod: BinaryenModule, binaryen: BinaryenAPI, kind: "sin" | "cos"): void {
  const f = binaryen.f32;
  const d = binaryen.f64;
  const X = 0;
  const A = 1;
  const K = 2;
  const R = 3;
  const Z = 4;
  const x = mod.f64.promote(mod.local.get(X, f));
  const k = (): number => mod.local.get(K, d);
  const z = (): number => mod.local.get(Z, f);
  // sin(r) ≈ r·(1 + z·(-1/6 + z·(1/120 + z·(-1/5040 + z·(1/362880)))))
  let poly = mod.f32.add(mod.f32.const(-1 / 5040), mod.f32.mul(z(), mod.f32.const(1 / 362880)));
  poly = mod.f32.add(mod.f32.const(1 / 120), mod.f32.mul(z(), poly));
  poly = mod.f32.add(mod.f32.const(-1 / 6), mod.f32.mul(z(), poly));
  poly = mod.f32.add(mod.f32.const(1), mod.f32.mul(z(), poly));
  poly = mod.f32.mul(mod.local.get(R, f), poly);
  // (-1)^k: k is even when floor(k/2)·2 == k, exact in f64 while |k| < 2^53
  const sign = mod.select(
    mod.f64.eq(
      mod.f64.mul(mod.f64.floor(mod.f64.mul(k(), mod.f64.const(0.5))), mod.f64.const(2)),
      k(),
    ),
    mod.f32.const(1),
    mod.f32.const(-1),
  );
  const body = mod.block(
    null,
    [
      mod.local.set(A, kind === "sin" ? x : mod.f64.add(x, mod.f64.const(MATH_PI / 2))),
      mod.local.set(
        K,
        mod.f64.nearest(mod.f64.mul(mod.local.get(A, d), mod.f64.const(1 / MATH_PI))),
      ),
      mod.local.set(
        R,
        mod.f32.demote(
          mod.f64.min(
            mod.f64.max(
              mod.f64.sub(mod.local.get(A, d), mod.f64.mul(k(), mod.f64.const(MATH_PI))),
              mod.f64.const(-MATH_PI / 2),
            ),
            mod.f64.const(MATH_PI / 2),
          ),
        ),
      ),
      mod.local.set(Z, mod.f32.mul(mod.local.get(R, f), mod.local.get(R, f))),
      mod.f32.mul(sign, poly),
    ],
    f,
  );
  mod.addFunction(`${MATH_FN_PREFIX}${kind}`, f, f, [d, d, f, f], body);
}

/** `$unworklet_tan`: tan(x) = sin(x)/cos(x). x is a param local = freely re-fetched. */
function buildTanFn(mod: BinaryenModule, binaryen: BinaryenAPI): void {
  const f = binaryen.f32;
  const body = mod.f32.div(
    mod.call(`${MATH_FN_PREFIX}sin`, [mod.local.get(0, f)], binaryen.f32),
    mod.call(`${MATH_FN_PREFIX}cos`, [mod.local.get(0, f)], binaryen.f32),
  );
  mod.addFunction(`${MATH_FN_PREFIX}tan`, binaryen.f32, binaryen.f32, [], body);
}

const MATH_LN2 = Math.LN2;

/**
 * `$unworklet_exp`: decompose x = k·ln2 + r (= k=round(x/ln2), r∈[-ln2/2,ln2/2]),
 * so exp(x) = 2^k · exp(r). exp(r) is a degree-5 Taylor (= error ~2.4e-6), and
 * 2^k reinterprets `(k+127)<<23` as f32. locals: 0=x(param) / 1=k_f / 2=r / 3=k_i.
 * When k is outside the f32 exponent range (= k>127 / k<-126), the bit-pack wraps
 * to garbage, so a select clamps overflow→+Inf / underflow→0 to conform to
 * `Math.exp` (= non-trapping). tanh likewise goes through exp(2x), so large
 * negative inputs saturate to ±1.
 */
function buildExpFn(mod: BinaryenModule, binaryen: BinaryenAPI): void {
  const f = binaryen.f32;
  const i = binaryen.i32;
  const X = 0;
  const KF = 1;
  const R = 2;
  const KI = 3;
  const r = (): number => mod.local.get(R, f);
  // exp(r) ≈ 1 + r·(1 + r·(1/2 + r·(1/6 + r·(1/24 + r·(1/120)))))
  let poly = mod.f32.const(1 / 120);
  poly = mod.f32.add(mod.f32.const(1 / 24), mod.f32.mul(r(), poly));
  poly = mod.f32.add(mod.f32.const(1 / 6), mod.f32.mul(r(), poly));
  poly = mod.f32.add(mod.f32.const(1 / 2), mod.f32.mul(r(), poly));
  poly = mod.f32.add(mod.f32.const(1), mod.f32.mul(r(), poly));
  poly = mod.f32.add(mod.f32.const(1), mod.f32.mul(r(), poly));
  // 2^k = reinterpret_f32((k_i + 127) << 23)
  const twoK = mod.f32.reinterpret(
    mod.i32.shl(mod.i32.add(mod.local.get(KI, i), mod.i32.const(127)), mod.i32.const(23)),
  );
  const body = mod.block(
    null,
    [
      mod.local.set(
        KF,
        mod.f32.nearest(mod.f32.mul(mod.local.get(X, f), mod.f32.const(1 / MATH_LN2))),
      ),
      mod.local.set(KI, mod.i32.trunc_s_sat.f32(mod.local.get(KF, f))),
      mod.local.set(
        R,
        mod.f32.sub(
          mod.local.get(X, f),
          mod.f32.mul(mod.local.get(KF, f), mod.f32.const(MATH_LN2)),
        ),
      ),
      // k outside the f32 exponent range = clamp overflow → +Inf / underflow → 0.
      // select is eager, but the garbage twoK·poly is simply discarded out of range.
      mod.select(
        mod.i32.gt_s(mod.local.get(KI, i), mod.i32.const(127)),
        mod.f32.const(Number.POSITIVE_INFINITY),
        mod.select(
          mod.i32.lt_s(mod.local.get(KI, i), mod.i32.const(-126)),
          mod.f32.const(0),
          mod.f32.mul(twoK, poly),
        ),
      ),
    ],
    f,
  );
  mod.addFunction(`${MATH_FN_PREFIX}exp`, binaryen.f32, binaryen.f32, [f, f, i], body);
}

/**
 * `$unworklet_log`: x = m·2^e (= e is the f32 exponent bits, m∈[1,2) is obtained
 * by reinterpreting the mantissa bits with the exponent pinned to 127).
 * log(x) = e·ln2 + log(m), where log(m) is the atanh series of t=(m-1)/(m+1):
 * 2·(t + t³/3 + t⁵/5 + t⁷/7) (= t∈[0,1/3], error ~3e-6). Out-of-domain / special
 * values conform to `Math.log` via select (= x<0 → NaN, x==0 → -Inf, NaN → NaN,
 * +Inf → +Inf), non-trapping. A subnormal input is normalized into the normal
 * range by ×2^24 before bit decomposition, and the result is corrected by 24·ln2
 * (= avoids the breakdown when exponent field=0).
 * locals: 0=x(param) / 1=bits(i32) / 2=m / 3=t / 4=s(=t²) / 5=xn(normalized input).
 */
function buildLogFn(mod: BinaryenModule, binaryen: BinaryenAPI): void {
  const f = binaryen.f32;
  const i = binaryen.i32;
  const X = 0;
  const BITS = 1;
  const M = 2;
  const T = 3;
  const S = 4;
  const XN = 5;
  // Smallest normal f32 = 2^-126. Below this (= subnormal, exponent field=0),
  // naive bit decomposition breaks down, so scale by 2^24 to push into the normal
  // range, decompose, and correct the log result by subtracting 24·ln2 (every
  // subnormal lands in the normal range under ×2^24: the smallest value
  // 2^-149·2^24 = 2^-125).
  const FLT_MIN_NORMAL = 2 ** -126;
  const SUBNORMAL_SCALE = 2 ** 24;
  const SUBNORMAL_LOG_OFFSET = 24 * MATH_LN2;
  const isSubnormal = (): number => mod.f32.lt(mod.local.get(X, f), mod.f32.const(FLT_MIN_NORMAL));
  const s = (): number => mod.local.get(S, f);
  // log(m) polynomial: poly_t = 1 + s·(1/3 + s·(1/5 + s·(1/7))), log(m) = 2·t·poly_t
  let polyT = mod.f32.add(mod.f32.const(1 / 5), mod.f32.mul(s(), mod.f32.const(1 / 7)));
  polyT = mod.f32.add(mod.f32.const(1 / 3), mod.f32.mul(s(), polyT));
  polyT = mod.f32.add(mod.f32.const(1), mod.f32.mul(s(), polyT));
  const logM = mod.f32.mul(mod.f32.mul(mod.f32.const(2), mod.local.get(T, f)), polyT);
  // e = ((bits >> 23) & 0xFF) - 127
  const eF = mod.f32.convert_s.i32(
    mod.i32.sub(
      mod.i32.and(mod.i32.shr_u(mod.local.get(BITS, i), mod.i32.const(23)), mod.i32.const(0xff)),
      mod.i32.const(127),
    ),
  );
  // The ×2^24 scaling of a subnormal makes eF come out 24 too large, so subtract 24·ln2 to undo it.
  const computed = mod.f32.sub(
    mod.f32.add(mod.f32.mul(eF, mod.f32.const(MATH_LN2)), logM),
    mod.select(isSubnormal(), mod.f32.const(SUBNORMAL_LOG_OFFSET), mod.f32.const(0)),
  );
  const body = mod.block(
    null,
    [
      // xn = x · (subnormal ? 2^24 : 1). The subsequent bit decomposition operates on xn.
      mod.local.set(
        XN,
        mod.f32.mul(
          mod.local.get(X, f),
          mod.select(isSubnormal(), mod.f32.const(SUBNORMAL_SCALE), mod.f32.const(1)),
        ),
      ),
      mod.local.set(BITS, mod.i32.reinterpret(mod.local.get(XN, f))),
      // m = reinterpret((bits & 0x007FFFFF) | 0x3F800000) ∈ [1, 2)
      mod.local.set(
        M,
        mod.f32.reinterpret(
          mod.i32.or(
            mod.i32.and(mod.local.get(BITS, i), mod.i32.const(0x7fffff)),
            mod.i32.const(0x3f800000),
          ),
        ),
      ),
      mod.local.set(
        T,
        mod.f32.div(
          mod.f32.sub(mod.local.get(M, f), mod.f32.const(1)),
          mod.f32.add(mod.local.get(M, f), mod.f32.const(1)),
        ),
      ),
      mod.local.set(S, mod.f32.mul(mod.local.get(T, f), mod.local.get(T, f))),
      mod.select(
        mod.f32.gt(mod.local.get(X, f), mod.f32.const(0)),
        // x>0 branch: bit-decomposing +Inf would turn it into a finite value near
        // 128·ln2 (m=1·2^128), so catch it first and keep +Inf. Only finite
        // positive values go through the approximation.
        mod.select(
          mod.f32.eq(mod.local.get(X, f), mod.f32.const(Number.POSITIVE_INFINITY)),
          mod.f32.const(Number.POSITIVE_INFINITY),
          computed,
        ),
        // x<=0 / NaN branch: only x==0 gives -Inf, everything else (= negative /
        // NaN) gives NaN. NaN makes both gt and eq(0) false, so it naturally falls
        // to the NaN side.
        mod.select(
          mod.f32.eq(mod.local.get(X, f), mod.f32.const(0)),
          mod.f32.const(Number.NEGATIVE_INFINITY),
          mod.f32.const(Number.NaN),
        ),
      ),
    ],
    f,
  );
  mod.addFunction(`${MATH_FN_PREFIX}log`, binaryen.f32, binaryen.f32, [i, f, f, f, f], body);
}

/**
 * `$unworklet_tanh`: the odd Taylor series x·(1 + z·(-1/3 + z·(2/15 +
 * z·(-17/315)))) with z = x² for |x| < 0.25, and 1 - 2/(exp(2x)+1) above. The
 * formula cancels near 0, where it loses the result's leading digits (4.6% off at
 * x = 1e-6, and 0 for tanh(1e-8)). The series' truncation error grows as x⁸, to
 * 3e-7 relative at 0.25, where the formula's error is about the same, so the
 * whole range stays within 3e-6 relative (the most of it exp's error, near
 * x = 0.5). The formula's numerator is finite (= 2), so large inputs saturate to
 * ±1 instead of Inf/Inf. select evaluates both arms; the discarded one may be Inf
 * or NaN.
 * locals: 0=x(param) / 1=z(=x²).
 */
function buildTanhFn(mod: BinaryenModule, binaryen: BinaryenAPI): void {
  const f = binaryen.f32;
  const X = 0;
  const Z = 1;
  const x = (): number => mod.local.get(X, f);
  const z = (): number => mod.local.get(Z, f);
  let series = mod.f32.add(mod.f32.const(2 / 15), mod.f32.mul(z(), mod.f32.const(-17 / 315)));
  series = mod.f32.add(mod.f32.const(-1 / 3), mod.f32.mul(z(), series));
  series = mod.f32.mul(x(), mod.f32.add(mod.f32.const(1), mod.f32.mul(z(), series)));
  const e2x = mod.call(`${MATH_FN_PREFIX}exp`, [mod.f32.mul(mod.f32.const(2), x())], f);
  const formula = mod.f32.sub(
    mod.f32.const(1),
    mod.f32.div(mod.f32.const(2), mod.f32.add(e2x, mod.f32.const(1))),
  );
  const body = mod.block(
    null,
    [
      mod.local.set(Z, mod.f32.mul(x(), x())),
      mod.select(mod.f32.lt(mod.f32.abs(x()), mod.f32.const(0.25)), series, formula),
    ],
    f,
  );
  mod.addFunction(`${MATH_FN_PREFIX}tanh`, f, f, [f], body);
}

/** Bits of |exponent| `$unworklet_pow` multiplies through exactly (= |y| ≤ 127). */
const EXACT_POW_BITS = 7;
const EXACT_POW_LIMIT = 2 ** EXACT_POW_BITS - 1;

/**
 * `$unworklet_pow`: JavaScript `**` on f32.
 *
 * An integral exponent with |y| ≤ 127 multiplies by squaring over its bits, so
 * every result JavaScript gives exactly (`10 ** 2`, `2 ** -3`, `(-3) ** 3`) is
 * exact here too and a square equals `x * x`. Zero, infinite and NaN bases follow
 * from the multiplications themselves, and a negative exponent takes the
 * reciprocal. Squaring compounds rounding error with every step, which is why
 * larger exponents leave this path.
 *
 * Every other exponent goes through exp(y·ln|x|). The sign bit of the base is
 * read (so -0 and -Inf keep their sign) and restored for an odd integral
 * exponent, and a finite negative base with a non-integral exponent is NaN. The
 * remaining special values fall out of exp and the logarithm: `1 ** Inf` is
 * exp(Inf·0) = NaN and `0.5 ** Inf` is exp(-Inf) = 0, as in JavaScript.
 *
 * The logarithm is computed here rather than by `$unworklet_log`, whose absolute
 * error (~1e-5 for |x| just below a power of two) a large exponent multiplies:
 * `0.99 ** -401` would be 0.4% off. Centering the mantissa on [√½, √2) keeps
 * t = (m-1)/(m+1) within ±0.172, so ln m = 2·atanh(t) is accurate relative to
 * ln|x| itself and the result stays within exp's ~2.4e-6 plus |y·ln x|·~2e-7
 * (the f32 rounding of y·ln|x| and of exp's k·ln2 included). On this path a
 * result beyond the normal float range comes out as 0 or Infinity, as from exp.
 * locals: 0=x(param) / 1=y(param) / 2=n(i32 = |y|) / 3=acc / 4=p(= x^(2^bit)) /
 * 5=r / 6=xn(= |x| scaled out of the subnormal range) / 7=bits(i32) / 8=m / 9=e /
 * 10=t / 11=s(= t²).
 */
function buildPowFn(mod: BinaryenModule, binaryen: BinaryenAPI): void {
  const f = binaryen.f32;
  const i = binaryen.i32;
  const X = 0;
  const Y = 1;
  const N = 2;
  const ACC = 3;
  const P = 4;
  const R = 5;
  const XN = 6;
  const BITS = 7;
  const M = 8;
  const E = 9;
  const T = 10;
  const S = 11;
  const x = (): number => mod.local.get(X, f);
  const y = (): number => mod.local.get(Y, f);
  const acc = (): number => mod.local.get(ACC, f);
  const p = (): number => mod.local.get(P, f);
  const integral = (): number => mod.f32.eq(mod.f32.floor(y()), y());

  const squaring: number[] = [
    mod.local.set(N, mod.i32.trunc_s_sat.f32(mod.f32.abs(y()))),
    mod.local.set(ACC, mod.f32.const(1)),
    mod.local.set(P, x()),
  ];
  for (let bit = 0; bit < EXACT_POW_BITS; bit++) {
    squaring.push(
      mod.local.set(
        ACC,
        mod.select(
          mod.i32.and(mod.local.get(N, i), mod.i32.const(1 << bit)),
          mod.f32.mul(acc(), p()),
          acc(),
        ),
      ),
    );
    if (bit < EXACT_POW_BITS - 1) squaring.push(mod.local.set(P, mod.f32.mul(p(), p())));
  }
  squaring.push(
    mod.select(mod.f32.lt(y(), mod.f32.const(0)), mod.f32.div(mod.f32.const(1), acc()), acc()),
  );

  // y - 2·floor(y/2) is y mod 2, which is exactly 1 only for an odd integer
  // (NaN for ±Inf, so neither infinity counts as odd).
  const odd = mod.f32.eq(
    mod.f32.sub(
      y(),
      mod.f32.mul(mod.f32.const(2), mod.f32.floor(mod.f32.mul(y(), mod.f32.const(0.5)))),
    ),
    mod.f32.const(1),
  );
  const signBit = mod.i32.lt_s(mod.i32.reinterpret(x()), mod.i32.const(0));
  const finiteNegative = mod.i32.and(
    mod.f32.lt(x(), mod.f32.const(0)),
    mod.f32.gt(x(), mod.f32.const(Number.NEGATIVE_INFINITY)),
  );
  const ax = (): number => mod.f32.abs(x());
  const subnormal = (): number => mod.f32.lt(ax(), mod.f32.const(2 ** -126));
  const m = (): number => mod.local.get(M, f);
  const s = (): number => mod.local.get(S, f);
  const aboveSqrt2 = (): number => mod.f32.gt(m(), mod.f32.const(Math.SQRT2));
  let series = mod.f32.add(mod.f32.const(1 / 5), mod.f32.mul(s(), mod.f32.const(1 / 7)));
  series = mod.f32.add(mod.f32.const(1 / 3), mod.f32.mul(s(), series));
  series = mod.f32.add(mod.f32.const(1), mod.f32.mul(s(), series));
  const lnM = mod.f32.mul(mod.f32.mul(mod.f32.const(2), mod.local.get(T, f)), series);
  const lnAbs = mod.select(
    mod.f32.gt(ax(), mod.f32.const(0)),
    mod.select(
      mod.f32.eq(ax(), mod.f32.const(Number.POSITIVE_INFINITY)),
      mod.f32.const(Number.POSITIVE_INFINITY),
      mod.f32.add(mod.f32.mul(mod.local.get(E, f), mod.f32.const(MATH_LN2)), lnM),
    ),
    mod.select(
      mod.f32.eq(ax(), mod.f32.const(0)),
      mod.f32.const(Number.NEGATIVE_INFINITY),
      mod.f32.const(Number.NaN),
    ),
  );
  const viaExpLog = [
    mod.local.set(
      XN,
      mod.f32.mul(ax(), mod.select(subnormal(), mod.f32.const(2 ** 24), mod.f32.const(1))),
    ),
    mod.local.set(BITS, mod.i32.reinterpret(mod.local.get(XN, f))),
    // m = the mantissa in [1, 2), e = the unbiased exponent (24 less for a subnormal).
    mod.local.set(
      M,
      mod.f32.reinterpret(
        mod.i32.or(
          mod.i32.and(mod.local.get(BITS, i), mod.i32.const(0x7fffff)),
          mod.i32.const(0x3f800000),
        ),
      ),
    ),
    mod.local.set(
      E,
      mod.f32.sub(
        mod.f32.convert_s.i32(
          mod.i32.sub(
            mod.i32.and(
              mod.i32.shr_u(mod.local.get(BITS, i), mod.i32.const(23)),
              mod.i32.const(0xff),
            ),
            mod.i32.const(127),
          ),
        ),
        mod.select(subnormal(), mod.f32.const(24), mod.f32.const(0)),
      ),
    ),
    // Center m on [√½, √2): both read m before it is halved.
    mod.local.set(
      E,
      mod.f32.add(
        mod.local.get(E, f),
        mod.select(aboveSqrt2(), mod.f32.const(1), mod.f32.const(0)),
      ),
    ),
    mod.local.set(
      M,
      mod.f32.mul(m(), mod.select(aboveSqrt2(), mod.f32.const(0.5), mod.f32.const(1))),
    ),
    mod.local.set(
      T,
      mod.f32.div(mod.f32.sub(m(), mod.f32.const(1)), mod.f32.add(m(), mod.f32.const(1))),
    ),
    mod.local.set(S, mod.f32.mul(mod.local.get(T, f), mod.local.get(T, f))),
    mod.local.set(R, mod.call(`${MATH_FN_PREFIX}exp`, [mod.f32.mul(y(), lnAbs)], f)),
    mod.select(
      mod.i32.and(finiteNegative, mod.i32.eqz(integral())),
      mod.f32.const(Number.NaN),
      mod.select(mod.i32.and(signBit, odd), mod.f32.neg(mod.local.get(R, f)), mod.local.get(R, f)),
    ),
  ];

  const body = mod.if(
    mod.i32.and(integral(), mod.f32.le(mod.f32.abs(y()), mod.f32.const(EXACT_POW_LIMIT))),
    mod.block(null, squaring, f),
    mod.block(null, viaExpLog, f),
  );
  mod.addFunction(
    `${MATH_FN_PREFIX}pow`,
    binaryen.createType([f, f]),
    f,
    [i, f, f, f, f, i, f, f, f, f],
    body,
  );
}

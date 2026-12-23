/**
 * Processor / subgraph constructors (`01-dsl.md` §1 + §5.6).
 *
 * - `defineProcessor((ctx) => ...)`: declares a processor body, returns
 *   `CompiledProcessor<C>` (= graph + schemaHash + worklet namespace).
 * - `defineSubgraph((...args) => ...)`: declares a reusable subgraph at
 *   module scope; lambda args are bound per-instance at `instantiate` time.
 * - `instantiate(subgraph, ...lambdaArgs, options?)`: instantiates a
 *   subgraph in declaration scope. Returns the subgraph body's method
 *   record directly (= no `SubgraphInstance<S>` wrapper, per Q54).
 */

import type {
  CompiledProcessor,
  ProcessorBody,
  ProcessorContext,
  ProcessorGraph,
  ProcessorOptions,
} from "./types.ts";
import type { CapturedGraph } from "./compile/ast.ts";
import {
  finalize,
  getCurrentCapture,
  isWrappedNode,
  newCaptureContext,
  runCapture,
} from "./compile/capture.ts";
import { DEFAULT_RENDER_QUANTUM_SIZE } from "./dsl/constants.ts";
import { checkParamsNamed } from "./dsl/declarations.ts";
import { makeWorkletNamespace } from "./worklet.ts";
import { schemaHash } from "./compile/schemaHash.ts";

/**
 * Brand the internal `CapturedGraph` as the opaque public
 * `ProcessorGraph` token. `compile()` (= Step 3.5) recovers the AST
 * through the same identity; external consumers see only the brand.
 */
function brandGraph(graph: CapturedGraph): ProcessorGraph {
  return graph as unknown as ProcessorGraph;
}

/**
 * Default capture rate for the eager `graph` (= the rate-independent metadata
 * view: declarations, layout, worklet namespace, schema hash). The real host
 * rate flows into `compile`'s re-capture (`ctx.sampleRate` is a build-time
 * constant used for coefficient precomputation, so the emitted statements are
 * rate-specific while the schema is not).
 */
export const DEFAULT_CAPTURE_RATE = 48000;

/**
 * Run a `defineProcessor` body through a fresh capture context with the given
 * compile target bound to `ctx` (`sampleRate`, `renderQuantumSize`), returning
 * the captured AST DAG. Re-runnable: every call uses an isolated context, so
 * `compile` can re-capture for the real target without mutating the eager graph.
 */
export function captureProcessor(
  body: (ctx: ProcessorContext) => ProcessorBody,
  sampleRate: number,
  renderQuantumSize: number = DEFAULT_RENDER_QUANTUM_SIZE,
): CapturedGraph {
  const captureCtx = newCaptureContext(renderQuantumSize);
  const compiledBody = runCapture(captureCtx, () => body({ sampleRate, renderQuantumSize }));
  runCapture(captureCtx, () => {
    compiledBody.process();
  });
  checkParamsNamed(captureCtx.declarations);
  return finalize(captureCtx);
}

export function defineProcessor<C = unknown>(
  body: (ctx: ProcessorContext) => ProcessorBody,
  options?: ProcessorOptions,
): CompiledProcessor<C> {
  // Eager capture at the default target (48000 Hz, 128 samples): declarations /
  // worklet namespace / schema hash do not depend on the target. `compile`
  // re-captures for the real target before layout and emission.
  const captured = captureProcessor(body, DEFAULT_CAPTURE_RATE);

  return {
    graph: brandGraph(captured),
    // Migration anchor (`01-dsl.md` §8.3): hashed over declarations only, so it
    // is stable across host rates and process-body edits — a preset blob keeps
    // matching unless the slot schema itself changes.
    schemaHash: schemaHash(captured),
    worklet: makeWorkletNamespace(captured),
    migrations: options?.migrations,
    ...(options?.id !== undefined ? { id: options.id } : {}),
    // Re-capture thunk: `compile` binds the real target here so coefficient
    // precomputation (`440 / ctx.sampleRate`, etc.) and per-call loop lengths use it.
    __capture: (sampleRate: number, renderQuantumSize?: number) =>
      brandGraph(captureProcessor(body, sampleRate, renderQuantumSize)),
    __compiledProcessor: undefined as unknown as C,
  };
}

/**
 * Opaque subgraph constructor result. Concrete generic constraint for
 * lambda args + method record is impl-phase fill (Q53).
 */
declare const subgraphBrand: unique symbol;

export interface SubgraphDecl<Args extends unknown[], Methods> {
  readonly [subgraphBrand]: { args: Args; methods: Methods };
}

const SUBGRAPH_BODY = Symbol("unworklet.subgraphBody");

export function defineSubgraph<Args extends unknown[], Methods>(
  body: (...args: Args) => Methods,
): SubgraphDecl<Args, Methods> {
  // Carry the body under a symbol key so instantiate can retrieve it and
  // run it inside the active capture.
  return { [SUBGRAPH_BODY]: body } as unknown as SubgraphDecl<Args, Methods>;
}

export type CreateSubgraphOptions = {
  name?: string;
};

/**
 * The number of parameters `fn` declares, including defaulted ones, which
 * `Function.length` stops counting at. Scans the parameter list of the source
 * text for top-level commas, skipping strings, template literals, regular
 * expressions, comments and nested brackets. A rest parameter takes any number
 * of args, so it counts as `fn.length` — the args before it.
 */
function declaredParamCount(fn: (...args: never[]) => unknown): number {
  const src = Function.prototype.toString.call(fn);
  const open = src.indexOf("(");
  const arrow = src.indexOf("=>");
  // `x => …` has no parenthesized list before its arrow.
  if (open === -1 || (arrow !== -1 && arrow < open)) return Math.max(fn.length, 1);
  let depth = 0;
  let count = 0;
  let pending = false;
  let prev = "(";
  for (let i = open + 1; i < src.length; i++) {
    const ch = src[i]!;
    const end = skipLiteral(src, i, prev);
    if (end !== undefined) {
      // A comment separates tokens; every other literal is part of a parameter.
      if (!isComment(src, i)) {
        pending = true;
        prev = "a";
      }
      i = end;
      continue;
    }
    if (/\s/.test(ch)) continue;
    prev = ch;
    if (ch === "(" || ch === "[" || ch === "{") {
      depth++;
      pending = true;
    } else if (ch === ")" || ch === "]" || ch === "}") {
      if (depth === 0) break;
      depth--;
    } else if (depth === 0 && ch === ",") {
      count++;
      pending = false;
    } else if (depth === 0 && ch === "." && src.startsWith("...", i)) {
      return fn.length;
    } else {
      pending = true;
    }
  }
  return Math.max(fn.length, count + (pending ? 1 : 0));
}

function isComment(src: string, i: number): boolean {
  return src[i] === "/" && (src[i + 1] === "/" || src[i + 1] === "*");
}

/**
 * If a string, template literal, regular expression or comment opens at `i`,
 * the index of its last character (clamped to the end of `src`); otherwise
 * undefined. `prev` is the last significant character before `i`: a `/` after
 * an operand (`)`, `]`, an identifier or number) is division, anywhere else it
 * opens a regular expression.
 */
function skipLiteral(src: string, i: number, prev: string): number | undefined {
  const ch = src[i];
  if (ch === '"' || ch === "'" || ch === "`") return skipString(src, i);
  if (ch !== "/") return undefined;
  if (src[i + 1] === "/") return `${src}\n`.indexOf("\n", i);
  if (src[i + 1] === "*") return `${src}*/`.indexOf("*/", i + 2) + 1;
  if (/[\w$)\]]/.test(prev)) return undefined;
  let inClass = false;
  for (let j = i + 1; j < src.length; j++) {
    const c = src[j];
    if (c === "\\") j++;
    else if (c === "[") inClass = true;
    else if (c === "]") inClass = false;
    else if (c === "/" && !inClass) return j;
  }
  return src.length;
}

/**
 * Index of the quote that closes the string or template literal opening at
 * `start` (clamped to the end of `src`).
 */
function skipString(src: string, start: number): number {
  const quote = src[start];
  for (let i = start + 1; i < src.length; i++) {
    const ch = src[i];
    if (ch === "\\") i++;
    else if (ch === quote) return i;
    else if (quote === "`" && ch === "$" && src[i + 1] === "{") {
      // Skip the interpolation, which may itself hold literals and braces.
      let depth = 0;
      let prev = "{";
      for (i += 1; i < src.length; i++) {
        const c = src[i]!;
        const end = skipLiteral(src, i, prev);
        if (end !== undefined) {
          if (!isComment(src, i)) prev = "a";
          i = end;
        } else if (!/\s/.test(c)) {
          prev = c;
          if (c === "{") depth++;
          else if (c === "}" && --depth === 0) break;
        }
      }
    }
  }
  return src.length;
}

// Treat a trailing argument as instantiate options only when it is a plain
// object whose sole key is `name` — this distinguishes it from a lambda arg that
// is a Node, an array, or a multi-key object.
function isCreateSubgraphOptions(v: unknown): v is CreateSubgraphOptions {
  return (
    v !== null &&
    typeof v === "object" &&
    !Array.isArray(v) &&
    !isWrappedNode(v) &&
    Object.keys(v).length > 0 &&
    Object.keys(v).every((k) => k === "name")
  );
}

/**
 * `instantiate(subgraph, ...lambdaArgs, options?)` (= §5.6, Q53/Q54).
 *
 * In declaration scope, the subgraph body runs **inside the active capture**, so
 * its internal state / buffer declarations are registered into the parent graph
 * under the instance name prefix (= each instance gets independent state). The
 * method record returned by the body is returned **as-is** (= no
 * `SubgraphInstance` wrapper, Q54). Each method closure captures the instance's
 * state and can later be invoked in expression scope.
 */
export function instantiate<Args extends unknown[], Methods>(
  subgraph: SubgraphDecl<Args, Methods>,
  // The subgraph's declared args, then optional options. Args reach the body
  // as passed, so a `Node` arg must already be a `Node` (`f32(0.5)`): a bare
  // number would fail on the first method-form call (`coef.add(x)`).
  ...rest: [...Args, CreateSubgraphOptions?]
): Methods {
  const body = (subgraph as unknown as Record<symbol, ((...a: Args) => Methods) | undefined>)[
    SUBGRAPH_BODY
  ];
  if (typeof body !== "function") {
    throw new Error("unworklet: instantiate requires a defineSubgraph(...) value");
  }
  let args: unknown[] = rest;
  let instanceName: string | undefined;
  const last = rest[rest.length - 1];
  // Treat the trailing argument as options only when it has the options shape
  // ({name} only) AND the number of rest args exceeds the parameters the lambda
  // declares (defaulted ones included).
  // Otherwise, for a subgraph whose outer lambda takes a {name}-shaped config,
  // instantiate(sg, {name:"osc"}) would have its object misread as options:
  // the type binds it to the lambda arg, but at runtime it gets sliced off and
  // the body sees undefined or its default (= a "types ⟺ runtime" violation).
  // Treating only a trailing arg past the declared parameters as options matches
  // TS's `[...Args, options?]` tuple interpretation.
  if (rest.length > 0 && isCreateSubgraphOptions(last) && rest.length > declaredParamCount(body)) {
    instanceName = last.name;
    args = rest.slice(0, -1);
  }
  const ctx = getCurrentCapture();
  // instantiate is declaration-scope only (§5.6.4 / Q34). Instantiating in
  // expression scope (= while currentLoopBody is active: forSample /
  // everyNSamples / handler body) is a graph-capture-time error. Even a plain
  // subgraph with no internal state is rejected here (= when there are internal
  // declarations, addDeclaration in the body raises the same error).
  if (ctx.currentLoopBody !== null) {
    throw new Error(
      "unworklet: instantiate(...) inside expression scope " +
        "(forSample / everyNSamples / handler body). Subgraph instantiation is only valid " +
        "in declaration scope — the top of a defineProcessor / defineSubgraph body, before " +
        "the returned process / method record. (stable ID 'scope-violation')",
    );
  }
  const name = instanceName ?? `__sg_${ctx.subgraphCount++}`;
  const prevPrefix = ctx.namePrefix;
  ctx.namePrefix = prevPrefix + name + "/";
  const declStart = ctx.declarations.length;
  let methods: Methods;
  try {
    methods = body(...(args as Args));
  } finally {
    ctx.namePrefix = prevPrefix;
  }
  // §8.1 / Q41: an instance with no name plus a named-factory slot (= user-named
  // / persistent / publish = userNamed true) would have its snapshot / main-side
  // path use the auto prefix '__sg_N/...', which is instantiation-order
  // dependent and causes positional drift → graph-capture-time error. A
  // plain-only instance (= all internal slots anonymous) needs no stable path,
  // so no name is required (= the common case, §8.1).
  if (instanceName === undefined) {
    const named = ctx.declarations
      .slice(declStart)
      .find((d) => "userNamed" in d && (d as { userNamed?: boolean }).userNamed === true);
    if (named !== undefined) {
      const slotName = (named as { name?: string }).name ?? "?";
      throw new Error(
        `unworklet: subgraph instance with a named/persistent/publish slot '${slotName}' ` +
          `must be given an explicit instance name ` +
          `(instantiate(subgraph, ...args, { name: '...' })). Without it the snapshot path ` +
          `'__sg_N/...' depends on instantiation order (§8.1 / Q41). ` +
          `(stable ID 'subgraph-missing-name')`,
      );
    }
  }
  return methods;
}

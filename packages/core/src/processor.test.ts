/**
 * Behavioral tests for `defineProcessor` (= Step 3.1 implementation in
 * `./processor.ts`) and the subgraph stubs (= Phase 8 placeholder).
 *
 * Covers: body lambda invocation with the placeholder `ProcessorContext`,
 * the single `process()` invocation during capture, propagation of throws
 * from both the body and the `process` lambda, the shape of the returned
 * `CompiledProcessor`, and the worklet-namespace stubs.
 */

import { expect, test } from "vite-plus/test";

import { defineProcessor, defineSubgraph, instantiate } from "./processor.ts";

test("`defineProcessor` invokes the body lambda with a `ProcessorContext`", () => {
  let observedSampleRate: number | null = null;
  defineProcessor((ctx) => {
    observedSampleRate = ctx.sampleRate;
    return { process: () => {} };
  });
  // Eager capture uses the default rate; `compile` re-captures at the host rate.
  expect(observedSampleRate).toBe(48000);
});

test("`defineProcessor` runs the returned `process` lambda exactly once during capture", () => {
  let processCalls = 0;
  defineProcessor(() => ({
    process: () => {
      processCalls += 1;
    },
  }));
  expect(processCalls).toBe(1);
});

test("`defineProcessor` returns a `CompiledProcessor` shape (= graph + schemaHash + worklet)", () => {
  const cp = defineProcessor(() => ({ process: () => {} }));
  // Real migration anchor (= same sync hash `compile()` produces).
  expect(cp.schemaHash).toMatch(/^[0-9a-f]{32}$/);
  expect(cp.graph).toBeDefined();
  expect(cp.worklet.parameterDescriptors).toEqual([]);
  expect(typeof cp.worklet.initialize).toBe("function");
  expect(typeof cp.worklet.process).toBe("function");
});

test("`defineProcessor` propagates throws from the body lambda", () => {
  expect(() =>
    defineProcessor(() => {
      throw new Error("body fail");
    }),
  ).toThrow("body fail");
});

test("`defineProcessor` propagates throws from the `process` lambda", () => {
  expect(() =>
    defineProcessor(() => ({
      process: () => {
        throw new Error("process fail");
      },
    })),
  ).toThrow("process fail");
});

test("instantiate rejects an object that was not declared with defineSubgraph", () => {
  expect(() =>
    defineProcessor(() => {
      // @ts-expect-error JavaScript callers can pass objects without subgraph branding.
      instantiate({});
      return { process: () => {} };
    }),
  ).toThrow(/instantiate requires a defineSubgraph/);
});

// Builds a body from source text, so the parameter list reaches
// Function.prototype.toString exactly as written (the test transpiler would
// strip comments and add parentheses).
function bodyFromSource(src: string): (...args: never[]) => object {
  // oxlint-disable-next-line typescript/no-implied-eval -- the source text is the subject under test
  return new Function(`return ${src};`)() as (...args: never[]) => object;
}

// Each body returns its parameters, so the method record shows what
// instantiate handed it.
test.each<[string, (...args: never[]) => object, unknown[], object]>([
  [
    "a defaulted {name} config",
    (config: { name: string } = { name: "default" }) => ({ config }),
    [{ name: "x" }],
    { config: { name: "x" } },
  ],
  [
    "a required arg before a defaulted {name} config",
    (a: number, config: { name: string } = { name: "d" }) => ({ a, config }),
    [1, { name: "x" }],
    { a: 1, config: { name: "x" } },
  ],
  [
    "defaults holding commas, brackets, strings and comments",
    // prettier-ignore
    (a: number[] = [1, 2], b = { k: "(,\")" }, c = `a${String(",")}${{ k: "}" }.k}b` /* ,) */, config = { name: "d" }) => ({ a, b, c, config }),
    [[3], { k: "x" }, "y", { name: "x" }],
    { a: [3], b: { k: "x" }, c: "y", config: { name: "x" } },
  ],
  [
    "defaults next to comments the transpiler would strip",
    bodyFromSource("(a = 1 /* ,) */, b = 2, // ,)\n config = {}) => ({ a, b, config })"),
    [2, 3, { name: "x" }],
    { a: 2, b: 3, config: { name: "x" } },
  ],
  [
    "a regular-expression default holding a quote",
    bodyFromSource('function (re = /"/) { return { re, n: arguments.length }; }'),
    [undefined, { name: "inst" }],
    { re: /"/, n: 1 },
  ],
  [
    "regular-expression defaults holding commas, slashes and brackets",
    bodyFromSource(
      "function (a = /,/, b = /[/,)]/g, c = `${/'/.source}`) { return { a, b, c, n: arguments.length }; }",
    ),
    [undefined, undefined, undefined, { name: "inst" }],
    { a: /,/, b: /[/,)]/g, c: "'", n: 3 },
  ],
  [
    "defaults holding divisions",
    bodyFromSource("function (a = 4 / 2, b = (1) / 2) { return { a, b, n: arguments.length }; }"),
    [undefined, undefined, { name: "inst" }],
    { a: 2, b: 0.5, n: 2 },
  ],
  // The scanner tells a regular expression from a division by the character
  // before the `/`. Where that guess is wrong, it still stops at the end of the
  // source rather than scanning past it.
  [
    "a division after a postfix increment",
    bodyFromSource("function (a = 1, b = a++ / 2) { return { a, b, n: arguments.length }; }"),
    [undefined, undefined, { name: "inst" }],
    { a: 2, b: 0.5, n: 2 },
  ],
  [
    "a regular expression after a keyword",
    bodyFromSource('function (a = typeof /"/) { return { a, n: arguments.length }; }'),
    [undefined, { name: "inst" }],
    { a: "object", n: 1 },
  ],
  ["a bare-parameter arrow", bodyFromSource("config => config"), [{ name: "x" }], { name: "x" }],
  [
    "a bare-parameter arrow returning a parenthesized record",
    bodyFromSource("config => ({ config })"),
    [{ name: "x" }],
    { config: { name: "x" } },
  ],
  [
    "a function-expression body with a defaulted config",
    function (config = { name: "d" }) {
      return { config };
    },
    [{ name: "x" }],
    { config: { name: "x" } },
  ],
  [
    "instance options to a zero-arg body",
    () => ({ none: true }),
    [{ name: "inst" }],
    { none: true },
  ],
  [
    "a defaulted config followed by instance options",
    (config: { name: string } = { name: "d" }) => ({ config }),
    [{ name: "x" }, { name: "inst" }],
    { config: { name: "x" } },
  ],
  [
    "instance options to a rest-args body",
    (...rest: unknown[]) => ({ rest }),
    [1, { name: "inst" }],
    { rest: [1] },
  ],
])("instantiate passes %s to the subgraph body", (_, body, passed, expected) => {
  const sg = defineSubgraph(body as (...a: unknown[]) => object);
  let methods: unknown;
  defineProcessor(() => {
    methods = (instantiate as (...a: unknown[]) => unknown)(sg, ...passed);
    return { process: () => {} };
  });
  expect(methods).toEqual(expected);
});

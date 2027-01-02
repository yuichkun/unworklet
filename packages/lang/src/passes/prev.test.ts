import { expect, test } from "vite-plus/test";

import { expectSameLoweredText, lower, renderLoweredText } from "../goldenHarness.ts";

const SR = 48000;
const mono = (declarations: string, value: string): string => `
${declarations}
const out = audioOutput({ channels: 1, name: "main" });
process(() => { forSample(i => { out.ch(0)[i] = ${value}; }); });`;

const decayExplicit = mono(
  `const sg = defineSubgraph(() => {
  const history = state.f32(0);
  return { run: (trigger: Node<"bool">) => {
    const value = select(trigger, f32(1), history.read().mul(f32(0.95)));
    history.write(value);
    return value;
  }};
});
const s = instantiate(sg);`,
  "s.run(i == 0)",
);

test.each([
  `Node<'f32'>`,
  `Node<"f32">`,
  `Node < /* scalar */ 'f32' >`,
  `(Node<'f32'>)`,
  "Result",
  `Node<"f32"> & { readonly tag?: never }`,
  `Result & { readonly tag?: never }`,
  `{ readonly tag?: never } & Result`,
])("$prev reads the scalar from return type %s", async (annotation) => {
  const source = mono(
    `type Result = Node<'f32'>;
const sg = defineSubgraph(() => ({
  run: (trigger: Node<'bool'>): ${annotation} => trigger ? 1 : $prev * 0.95,
}));
const s = instantiate(sg);`,
    "s.run(i == 0)",
  );
  const lowered = lower(source);
  const loweredExplicit = lower(decayExplicit);
  const actual = await renderLoweredText(lowered, {
    sampleRate: SR,
    duration: 128 / SR,
  });
  await expectSameLoweredText(lowered, loweredExplicit);
  const explicit = await renderLoweredText(loweredExplicit, {
    sampleRate: SR,
    duration: 128 / SR,
  });
  expect(actual.outputs.main[0]).toEqual(explicit.outputs.main[0]);
  let value = 1;
  for (const sample of actual.outputs.main[0]!) {
    expect(sample).toBe(value);
    value = Math.fround(value * Math.fround(0.95));
  }
});

const accumulatorExplicit = mono(
  `const sg = defineSubgraph(() => {
  const history = state.f32(0);
  return { run: (x: Node<"f32">) => {
    const value = x.add(history.read());
    history.write(value);
    return value;
  }};
});
const s = instantiate(sg);`,
  "s.run(f32(1))",
);

test.each([
  `const sg = defineSubgraph(() => ({ run: (x: Node<"f32">) => { const __r = x + $prev; return __r; } }));`,
  `const sg = defineSubgraph(() => ({ run: (__r: Node<"f32">) => __r + $prev }));`,
  `const sg = defineSubgraph(() => { const __r = f32(1); return { run: () => __r + $prev }; });`,
  `const sg = defineSubgraph(() => ({ run: (x: Node<"f32">) => { const __r = x + $prev; if (true) return __r; return x; } }));`,
  `const sg = defineSubgraph(() => ({ run: (x: Node<"f32">) => { const __r = x; const __r_1 = __r + $prev; return __r_1; } }));`,
  `const sg = defineSubgraph(() => { const __prev_0 = f32(1); return { run: () => __prev_0 + $prev }; });`,
])("$prev generated bindings preserve authored identifiers: %s", async (declaration) => {
  const source = mono(`${declaration}\nconst s = instantiate(sg);`, "s.run(f32(1))");
  const lowered = lower(source);
  const loweredExplicit = lower(accumulatorExplicit);
  await expectSameLoweredText(lowered, loweredExplicit);
  const result = await renderLoweredText(lowered, {
    sampleRate: SR,
    duration: 128 / SR,
  });
  expect([...result.outputs.main[0]!]).toEqual(Array.from({ length: 128 }, (_, i) => i + 1));
});

const onepoleExplicit = mono(
  `const sg = defineSubgraph((coef: Node<"f32">) => {
  const history = state.f32(0);
  return { process: (x: Node<"f32">) => {
    const value = coef.mul(x).add(f32(1).sub(coef).mul(history.read()));
    history.write(value);
    return value;
  }};
});
const lp = instantiate(sg, f32(0.5), { name: "lp" });`,
  "lp.process(f32(1))",
);

test.each([
  [
    "an aliased core import",
    `import { defineSubgraph as define } from "@unworklet/core";
const sg = define((coef: Node<"f32">) => ({
  process: (x: Node<"f32">) => coef * x + (1 - coef) * $prev,
}));`,
  ],
  [
    "a namespace core import",
    `import * as core from "@unworklet/core";
const sg = core.defineSubgraph((coef: Node<"f32">) => ({
  process: (x: Node<"f32">) => coef * x + (1 - coef) * $prev,
}));`,
  ],
  [
    "a method shorthand",
    `const sg = defineSubgraph((coef: Node<"f32">) => ({
  process(x: Node<"f32">) { return coef * x + (1 - coef) * $prev; },
}));`,
  ],
  [
    "a function-expression method",
    `const sg = defineSubgraph((coef: Node<"f32">) => ({
  process: function (x: Node<"f32">) { return coef * x + (1 - coef) * $prev; },
}));`,
  ],
  [
    "a local arrow returned by shorthand",
    `const sg = defineSubgraph((coef: Node<"f32">) => {
  const process = (x: Node<"f32">) => coef * x + (1 - coef) * $prev;
  return { process };
});`,
  ],
  [
    "a local function declaration returned by reference",
    `const sg = defineSubgraph((coef: Node<"f32">) => {
  function tick(x: Node<"f32">) { return coef * x + (1 - coef) * $prev; }
  return { process: tick };
});`,
  ],
  [
    "a methods object returned through a local const",
    `const sg = defineSubgraph((coef: Node<"f32">) => {
  const api = { process: (x: Node<"f32">) => coef * x + (1 - coef) * $prev };
  return api;
});`,
  ],
  [
    "a function-expression factory",
    `const sg = defineSubgraph(function (coef: Node<"f32">) {
  return { process: (x: Node<"f32">) => coef * x + (1 - coef) * $prev };
});`,
  ],
])("$prev lowers in %s", async (_, declaration) => {
  const source = mono(
    `${declaration}\nconst lp = instantiate(sg, f32(0.5), { name: "lp" });`,
    "lp.process(f32(1))",
  );
  const lowered = lower(source);
  expect(lowered).not.toContain("$prev");
  const actual = await renderLoweredText(lowered, { sampleRate: SR, duration: 128 / SR });
  const explicit = await renderLoweredText(lower(onepoleExplicit), {
    sampleRate: SR,
    duration: 128 / SR,
  });
  expect([...actual.outputs.main[0]!].slice(0, 4)).toEqual([0.5, 0.75, 0.875, 0.9375]);
  expect(actual.outputs.main[0]).toEqual(explicit.outputs.main[0]);
});

test.each([
  `const shared = (x: Node<"f32">) => x + $prev;
const sg = defineSubgraph(() => ({ run: shared }));`,
  `function shared(x: Node<"f32">) { return x + $prev; }
const sg = defineSubgraph(() => ({ run: shared }));`,
  `const sg = defineSubgraph(() => { let run = (x: Node<"f32">) => x + $prev; return { run }; });`,
  `const sg = defineSubgraph(() => { const api = { run: (x: Node<"f32">) => x + $prev }; return { ...api }; });`,
])("$prev stays raw where the method is not a factory-local function: %s", (declaration) => {
  const source = mono(`${declaration}\nconst s = instantiate(sg);`, "s.run(f32(1))");
  expect(lower(source)).toContain("$prev");
});

test("one function returned under two keys shares one slot, and non-methods are left alone", async () => {
  const source = mono(
    `const sg = defineSubgraph((k: Node<"f32">) => {
  function tick(x: Node<"f32">): Node<"f32">;
  function tick(x: Node<"f32">) { return x + $prev; }
  return { gain: k, run: tick, again: tick, label: "acc" };
});
const s = instantiate(sg, f32(1));`,
    "s.run(f32(1))",
  );
  const lowered = lower(source);
  expect(lowered).not.toContain("$prev");
  expect(lowered.match(/state\.f32\(0\)/g)).toHaveLength(1);
  const result = await renderLoweredText(lowered, { sampleRate: SR, duration: 128 / SR });
  expect([...result.outputs.main[0]!].slice(0, 3)).toEqual([1, 2, 3]);
});

/**
 * Regression repros for the 20 bugs the exhaustive bug-hunt surfaced, grouped by
 * root cause. Each is the minimal case that exposed a wrong lowering (NaN, wrong
 * branch, or crash) — they must all stay green.
 */

import { expect, test } from "vite-plus/test";

import { expectSameLowering, lower, renderLowered } from "../goldenHarness.ts";

const SR = 48000;
const cfg = (inputs?: Record<string, Float32Array[]>, params?: Record<string, number[]>) => ({
  sampleRate: SR,
  duration: 128 / SR,
  ...(inputs ? { inputs } : {}),
  ...(params ? { params } : {}),
});
const mono = (decls: string, body: string): string => `
const input = audioInput({ channels: 1, name: "main" });
const out = audioOutput({ channels: 1, name: "main" });
${decls}
process(() => { forSample((i) => { ${body} }); });
`;
const stereo = (decls: string, body: string): string => `
const input = audioInput({ channels: 2, name: "main" });
const out = audioOutput({ channels: 2, name: "main" });
${decls}
process(() => { forSample((i) => { ${body} }); });
`;

// ─── Root A: index-read as a direct operator operand ───────────────────────
test("A1 channel index-read operand: input.ch(0)[i] * 2 + 0.1 → 0.6", async () => {
  const r = await renderLowered(
    mono("", `out.ch(0).at(i).write(input.ch(0)[i] * 2 + 0.1);`),
    cfg({ main: [new Float32Array(128).fill(0.25)] }),
  );
  expect(r.outputs.main![0]![0]).toBeCloseTo(0.6, 5);
});

test("A2 param index-read operand: a[i] * a[i] with param a=2 → 4", async () => {
  const r = await renderLowered(
    mono(
      `const a = param.f32({ default: 1, min: 0, max: 4, automationRate: "a-rate" });`,
      `out.ch(0).at(i).write(a[i] * a[i]);`,
    ),
    cfg({ main: [new Float32Array(128)] }, { a: [2] }),
  );
  expect(r.outputs.main![0]![0]).toBeCloseTo(4, 4);
});

test("A3 Ex1 flagship: out.left[i] = input.left[i] * gain[i] (stereo) ≡ chain", async () => {
  const decls = `const gain = param.f32({ default: 1, min: 0, max: 4, automationRate: "a-rate" }).named("gain");`;
  await expectSameLowering(
    stereo(
      decls,
      `out.left[i] = input.left[i] * gain[i]; out.right[i] = input.right[i] * gain[i];`,
    ),
    stereo(
      decls,
      `out.left.at(i).write(input.left.at(i).mul(gain.at(i))); out.right.at(i).write(input.right.at(i).mul(gain.at(i)));`,
    ),
  );
});

test("A4 buffer index-read scaled by a number: buf[h] * 0.5 ≡ buf.read(h).mul(0.5)", async () => {
  const decls = `const buf = state.buffer.f32({ size: 8 }).named("buf"); const h = state.i32(0).named("h");`;
  await expectSameLowering(
    mono(decls, `const hh = h.read(); out.ch(0).at(i).write(buf[hh] * 0.5);`),
    mono(decls, `const hh = h.read(); out.ch(0).at(i).write(buf.read(hh).mul(0.5));`),
  );
});

// ─── Root B: const-binding hop / sugar-helper call / union ─────────────────
test("B1 const bound to an operator result stays DSP downstream", async () => {
  const r = await renderLowered(
    mono("", `const x = input.ch(0).at(i) * 2; out.ch(0).at(i).write(x - x * x);`),
    cfg({ main: [new Float32Array(128).fill(0.3)] }),
  );
  // x = 0.6 ; x - x*x = 0.6 - 0.36 = 0.24
  expect(r.outputs.main![0]![0]).toBeCloseTo(0.24, 5);
});

test("B2 const bound to (state+i)%N is a DSP index downstream", async () => {
  const decls = `const buf = state.buffer.f32({ size: 32 }).named("buf"); const head = state.i32(0).named("head");`;
  await expectSameLowering(
    mono(
      decls,
      `const wIdx = (head + i) % 32; buf[wIdx] = input.ch(0).at(i); out.ch(0).at(i).write(buf[(wIdx + 1) % 32]);`,
    ),
    mono(
      decls,
      `const wIdx = head.read().add(i).mod(32); buf.write(wIdx, input.ch(0).at(i)); out.ch(0).at(i).write(buf.read(wIdx.add(1).mod(32)));`,
    ),
  );
});

test("B3 sugar-bodied helper call as an operator operand lowers", async () => {
  const r = await renderLowered(
    mono(
      `const double = (v: Node<"f32">) => v * 2;`,
      `out.ch(0).at(i).write(-double(input.ch(0).at(i)));`,
    ),
    cfg({ main: [new Float32Array(128).fill(0.3)] }),
  );
  expect(r.outputs.main![0]![0]).toBeCloseTo(-0.6, 5); // -(0.3*2)
});

test("B4 pipe(x, helper) as an operator operand lowers", async () => {
  const r = await renderLowered(
    mono(
      `const double = (v: Node<"f32">) => v * 2;`,
      `out.ch(0).at(i).write(pipe(input.ch(0).at(i), double) * 0.5);`,
    ),
    cfg({ main: [new Float32Array(128).fill(0.4)] }),
  );
  expect(r.outputs.main![0]![0]).toBeCloseTo(0.4, 5); // (0.4*2)*0.5
});

test("B5 const bound to a Node|State ternary classifies as Node (no spurious .read())", async () => {
  const decls = `const hold = state.f32(0).named("hold"); const hc = state.i32(0).named("hc");`;
  await expectSameLowering(
    mono(
      decls,
      `const held = hc.read() % 8 == 0 ? input.ch(0).at(i) : hold; out.ch(0).at(i).write(held); hold.write(held);`,
    ),
    mono(
      decls,
      `const held = select(hc.read().mod(8).eq(0), input.ch(0).at(i), hold.read()); out.ch(0).at(i).write(held); hold.write(held);`,
    ),
  );
});

// ─── Root C: bare State in synthesized / JS-boolean positions ──────────────
test("C1 if-sugar reads a bare bool-State condition (single write)", async () => {
  const decls = `const c = state.bool(true).named("c"); const acc = state.f32(0).named("acc");`;
  await expectSameLowering(
    mono(decls, `if (c) acc.write(f32(1));`),
    mono(decls, `acc.write(select(c.read(), f32(1), acc.read()));`),
  );
});

test("C2 if-sugar reads a bare bool-State condition (guarded emit)", async () => {
  const decls = `const c = state.bool(true).named("c"); const ev = event({ to: "main", name: "ev" });`;
  await expectSameLowering(
    mono(decls, `if (c) ev.emit({ atSample: i });`),
    mono(decls, `ev.emitIf(c.read(), { atSample: i });`),
  );
});

test("C3 bare State as a branch of a JS-boolean ternary auto-reads", async () => {
  const decls = `const s = state.f32(0.5).named("s"); const N = 2;`;
  const r = await renderLowered(
    mono(decls, `out.ch(0).at(i).write((N > 1) ? s : 0);`),
    cfg({ main: [new Float32Array(128)] }),
  );
  expect(r.outputs.main![0]![0]).toBeCloseTo(0.5, 5);
});

test("C4 bare State in an emit-payload field auto-reads", async () => {
  const decls = `const lastVel = state.i32(100).named("lastVel"); const fired = event<{ vel: number }>({ to: "main", name: "fired" });`;
  await expectSameLowering(
    mono(decls, `if (i > -1) fired.emit({ atSample: i, vel: lastVel });`),
    mono(decls, `fired.emitIf(i.gt(-1), { atSample: i, vel: lastVel.read() });`),
  );
});

// ─── Root D: $prev structural gaps ─────────────────────────────────────────
test("D1 block-bodied subgraph method with $prev", async () => {
  const decls = `const sg = defineSubgraph((coef: Node<"f32">) => ({ run: (x: Node<"f32">) => { return coef * x + (1 - coef) * $prev; } })); const lp = instantiate(sg, f32(0.5), { name: "lp" });`;
  const r = await renderLowered(
    mono(decls, `out.ch(0).at(i).write(lp.run(input.ch(0).at(i)));`),
    cfg({ main: [new Float32Array(128).fill(1)] }),
  );
  expect(Number.isFinite(r.outputs.main![0]![10]!)).toBe(true);
  expect(r.outputs.main![0]![10]).toBeGreaterThan(0); // settling one-pole on a DC input
});

test("D2 $prev subgraph factory pre-return decls are lowered", async () => {
  const decls = `const sg = defineSubgraph((coef: Node<"f32">) => { const g = coef * 2; return { run: (x: Node<"f32">) => g * x + $prev }; }); const s = instantiate(sg, f32(0.25), { name: "s" });`;
  const r = await renderLowered(
    mono(decls, `out.ch(0).at(i).write(s.run(input.ch(0).at(i)));`),
    cfg({ main: [new Float32Array(128).fill(1)] }),
  );
  expect(Number.isFinite(r.outputs.main![0]![5]!)).toBe(true);
});

// ─── Root E: auto-name gaps ────────────────────────────────────────────────
test("E1 param.expose({name}) is not clobbered by auto-name", async () => {
  // Binding name (cutoff) ≠ exposed name (viaExpose): if auto-name wrongly appended
  // `.named("cutoff")` the two would diverge; correct behaviour leaves expose alone.
  const body = `out.ch(0).at(i).write(cutoff.at(i));`;
  await expectSameLowering(
    mono(
      `const cutoff = param.f32({ default: 1, min: 0, max: 2, automationRate: "k-rate" }).expose({ name: "viaExpose" });`,
      body,
    ),
    mono(
      `const viaExpose2 = param.f32({ default: 1, min: 0, max: 2, automationRate: "k-rate" }).expose({ name: "viaExpose" });`,
      `out.ch(0).at(i).write(viaExpose2.at(i));`,
    ),
  );
});

test("E2 audioInput with an identifier options arg keeps its options", async () => {
  await expectSameLowering(
    `const opts = { channels: 1, name: "main" }; const inA = audioInput(opts); const out = audioOutput({ channels: 1, name: "main" }); process(() => { forSample((i) => { out.ch(0).at(i).write(inA.ch(0).at(i)); }); });`,
    `const inA = audioInput({ channels: 1, name: "main" }); const out = audioOutput({ channels: 1, name: "main" }); process(() => { forSample((i) => { out.ch(0).at(i).write(inA.ch(0).at(i)); }); });`,
  );
});

test("E3 state.expose({...without name}) auto-derives the binding name", async () => {
  await expectSameLowering(
    mono(
      `const meterL = state.f32(0).expose({ snapshot: "transient", publish: { rateFps: 30 } });`,
      `meterL.write(input.ch(0).at(i).abs());`,
    ),
    mono(
      `const meterL = state.f32(0).expose({ name: "meterL", snapshot: "transient", publish: { rateFps: 30 } });`,
      `meterL.write(input.ch(0).at(i).abs());`,
    ),
  );
});

// ── A stale classification applied to a rewritten expression ───────────────
//
// `classify()` answers for the expression AS WRITTEN. Visiting can replace that
// expression — `a && b` becomes `and(…)`, `c ? x : y` becomes `select(…)`, both
// already `Node<T>` — and four call sites applied the original answer to the
// replacement, emitting `.read()` on a call. TypeScript types `State<T> && State<T>`
// as `State<T>`, so every one of these type-checks and then dies at capture with
// `TypeError: and(...).read is not a function`.
//
// Both sugars in each case are documented on their own; only the composition broke.
// Found by the pre-release audit of #43.

const twoGates = `
const a = state.bool(true).named("a");
const b = state.bool(false).named("b");
const level = state.f32(0).named("level");
`;

test("REGRESSION: `if (a && b)` over two bare states lowers without double-reading", async () => {
  await expectSameLowering(
    mono(twoGates, `if (a && b) level.write(f32(1)); out.ch(0)[i] = level;`),
    mono(
      twoGates,
      `level.write(select(and(a.read(), b.read()), f32(1), level.read())); out.ch(0)[i] = level.read();`,
    ),
  );
});

test("REGRESSION: `(a && b) ? x : y` over two bare states lowers without double-reading", async () => {
  await expectSameLowering(
    mono(twoGates, `out.ch(0)[i] = (a && b) ? f32(1) : f32(0);`),
    mono(twoGates, `out.ch(0).at(i).write(select(and(a.read(), b.read()), f32(1), f32(0)));`),
  );
});

test("REGRESSION: `a && b && c` chains without double-reading the inner and", async () => {
  const three = `${twoGates}const c = state.bool(true).named("c");
`;
  await expectSameLowering(
    mono(three, `out.ch(0)[i] = select(a && b && c, f32(1), f32(0));`),
    mono(
      three,
      `out.ch(0).at(i).write(select(and(and(a.read(), b.read()), c.read()), f32(1), f32(0)));`,
    ),
  );
});

test("REGRESSION: a const bound to `a && b` reads once, not twice", async () => {
  await expectSameLowering(
    mono(twoGates, `const g = a && b; out.ch(0)[i] = select(g, f32(1), f32(0));`),
    mono(
      twoGates,
      `const g = and(a.read(), b.read()); out.ch(0).at(i).write(select(g, f32(1), f32(0)));`,
    ),
  );
});

test("REGRESSION: `not()` over a const bound to `a && b` reads once, not twice", async () => {
  await expectSameLowering(
    mono(twoGates, `const g = a && b; out.ch(0)[i] = select(not(g), f32(1), f32(0));`),
    mono(
      twoGates,
      `const g = and(a.read(), b.read()); out.ch(0).at(i).write(select(not(g), f32(1), f32(0)));`,
    ),
  );
});

test("REGRESSION: `c ? x : y` with two bare-state branches lowers without double-reading", async () => {
  const decls = `
const c = state.bool(true).named("c");
const x = state.f32(0.25).named("x");
const y = state.f32(0.75).named("y");
`;
  await expectSameLowering(
    mono(decls, `out.ch(0)[i] = c ? x : y;`),
    mono(decls, `out.ch(0).at(i).write(select(c.read(), x.read(), y.read()));`),
  );
});

// ─── Classification resolves the type, not its printed name (#188 / #229) ──
test.each([
  ["a type alias of Node", `type Sample = Node<"f32">;`, `(x: Sample) => x * 2`],
  ["a generic constrained to Node", "", `<T extends Node<"f32">>(x: T) => x * 2`],
  ["a type alias of State", `type S = State<"f32">;`, `(x: S) => x * 2`],
  [
    "a generic constrained to an aliased Node",
    `type Sample = Node<"f32">;`,
    `<T extends Sample>(x: T) => x * 2`,
  ],
  ["an intersection with Node", "", `(x: Node<"f32"> & { readonly tag?: never }) => x * 2`],
])("REGRESSION #188: an operator over %s lowers as DSP", async (_name, alias, helper) => {
  const isState = alias.includes("State");
  const source = `import type { Node, State } from "@unworklet/core";
${alias}
const out = audioOutput({ channels: 1, name: "main" });
const s = state.f32(0.25);
const twice = ${helper};
process(() => forSample((i) => out.ch(0).at(i).write(twice(${isState ? "s" : "f32(0.25)"}))));
`;
  const r = await renderLowered(source, cfg());
  expect(Array.from(r.outputs.main![0]!.slice(0, 4))).toEqual([0.5, 0.5, 0.5, 0.5]);
});

test("REGRESSION #229: an array of buffers is an array, its element is the buffer", async () => {
  const source = `
const input = audioInput({ channels: 2, name: "main" });
const out = audioOutput({ channels: 2, name: "main" });
const lines = [state.buffer.f32({ size: 4 }), state.buffer.f32({ size: 4 })];
process(() => forSample((i) => {
  for (let c = 0; c < 2; c++) {
    lines[c][0] = input.ch(c)[i];
    out.ch(c)[i] = lines[c][0] * 2 + lines[c].read(0);
  }
}));
`;
  const r = await renderLowered(
    source,
    cfg({ main: [new Float32Array(128).fill(0.25), new Float32Array(128).fill(0.5)] }),
  );
  expect(r.outputs.main![0]![0]).toBe(0.75);
  expect(r.outputs.main![1]![0]).toBe(1.5);
});

test("REGRESSION #229: an array of channel views indexes the array, not the view", async () => {
  await expectSameLowering(
    stereo(
      "const ins = [input.ch(0), input.ch(1)];",
      `out.ch(0)[i] = ins[1][i]; out.ch(1)[i] = ins[0][i];`,
    ),
    stereo(
      "const ins = [input.ch(0), input.ch(1)];",
      `out.ch(0).at(i).write(ins[1].at(i)); out.ch(1).at(i).write(ins[0].at(i));`,
    ),
  );
});

// ─── Chained index writes keep the assigned value (#232) ───────────────────
test.each([
  ["two output channels", "", `out.left[i] = out.right[i] = input.ch(0)[i] * 2;`],
  [
    "a buffer then an output channel",
    "const buf = state.buffer.f32({ size: 4 });",
    `out.left[i] = buf[0] = input.ch(0)[i] * 2; out.right[i] = buf[0];`,
  ],
  [
    "a parenthesized write in a const initializer",
    "",
    `const y = (out.left[i] = input.ch(0)[i] * 2); out.right[i] = y;`,
  ],
])("REGRESSION #232: a chained index write through %s writes the value", async (_n, d, body) => {
  const source = `
const input = audioInput({ channels: 1, name: "main" });
const out = audioOutput({ channels: 2, name: "main" });
${d}
process(() => { forSample((i) => { ${body} }); });
`;
  const r = await renderLowered(source, cfg({ main: [new Float32Array(128).fill(0.25)] }));
  expect(r.outputs.main![0]![0]).toBe(0.5);
  expect(r.outputs.main![1]![0]).toBe(0.5);
});

test("REGRESSION #232: a chained write evaluates each operand once, in source order", () => {
  const lowered = lower(
    stereo("const buf = state.buffer.f32({ size: 4 });", `out.left[i] = buf[0] = input.ch(0)[i];`),
  );
  expect(lowered).toContain(
    "out.left.at(i).write(((s, k, v) => (s.write(k, v), v))(buf, 0, input.ch(0).at(i)))",
  );
});

test.each([
  ["an expression statement", `out.ch(0)[i] = input.ch(0)[i];`],
  ["a void operand", `void (out.ch(0)[i] = input.ch(0)[i]);`],
  ["a comma sequence", `(out.ch(0)[i] = input.ch(0)[i]), (out.ch(0)[i] = input.ch(0)[i]);`],
  ["a for clause", `for (out.ch(0)[i] = input.ch(0)[i]; false; out.ch(0)[i] = input.ch(0)[i]) {}`],
])(
  "REGRESSION #232: an index write whose value is discarded in %s stays a plain write",
  (_n, body) => {
    const lowered = lower(mono("", body));
    expect(lowered).toContain("out.ch(0).at(i).write(input.ch(0).at(i))");
    expect(lowered).not.toContain("=> (s.write");
  },
);

test("REGRESSION #232: an arrow's concise-body index write stays a plain write", () => {
  const lowered = lower(`
const input = audioInput({ channels: 1, name: "main" });
const out = audioOutput({ channels: 1, name: "main" });
process(() => forSample((i) => (out.ch(0)[i] = input.ch(0)[i])));
`);
  expect(lowered).toContain("out.ch(0).at(i).write(input.ch(0).at(i))");
  expect(lowered).not.toContain("=> (s.write");
});

// ─── A state narrowed to never by an `==` condition stays a state (#259) ────
const midi = (decls: string, body: string): string => `
const out = audioOutput({ channels: 1, name: "main" });
const keys = event.midi({ from: "main", name: "keys" });
${decls}
process(() => {
  keys.onEvent("noteOn", ({ note }) => { ${body} });
  forSample((i) => { out.ch(0)[i] = 0; });
});
`;

test.each([
  [
    "a write to the compared state",
    `if (note == held) held.write(-1);`,
    `if (eq(note, held)) held.write(-1);`,
  ],
  [
    "a strict comparison",
    `if (note === held) held.write(-1);`,
    `if (eq(note, held)) held.write(-1);`,
  ],
  [
    "a read of the compared state",
    `if (note == held) repeated.write(held);`,
    `if (eq(note, held)) repeated.write(held);`,
  ],
  [
    "the else branch of !=",
    `if (note != held) repeated.write(0); else repeated.write(held);`,
    `if (not(eq(note, held))) repeated.write(0); else repeated.write(held);`,
  ],
])("REGRESSION #259: an if comparing a state with == lowers %s", async (_n, sugar, explicit) => {
  const decls = `const held = state.i32(-1).named("held"); const repeated = state.i32(-1).named("repeated");`;
  await expectSameLowering(midi(decls, sugar), midi(decls, explicit));
});

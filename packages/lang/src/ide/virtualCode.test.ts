/**
 * Unit tests for the virtual-code generator. These assert two things directly off
 * the {@link generateVirtualCode} output (no language service):
 *
 *  1. DESUGAR TEXT — the sugar a `.uwk.ts` file uses is rewritten to the exact chain
 *     primitives stock TypeScript accepts (`a * b` → `mul(a, b)`, `out[i] = v` →
 *     `out.at(i).write(v)`, a bare `state` read → `state.read()`, …), and only those.
 *  2. MAPPINGS — every author-written span maps back 1:1 (so hover / rename / errors
 *     land on the real token), and injected glue maps as a zero-width verification
 *     anchor (so diagnostics still project back, invisibly to navigation).
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import type { CodeMapping } from "@volar/language-core";
import { expect, test } from "vite-plus/test";

import { COLLIDING_HELPERS, GENERATED_HELPER_EXPRESSIONS } from "../../test/generated-helpers.ts";
import { generateVirtualCode, type VirtualCodeResult } from "./virtualCode.ts";

/** A mono processor body around `decls` + per-sample `body`. */
function mono(decls: string, body: string): string {
  return `const input = audioInput({ channels: 1, name: "main" });
const out = audioOutput({ channels: 1, name: "main" });
${decls}process(() => {
  forSample((i) => {
${body}
  });
});`;
}

const gen = (src: string): VirtualCodeResult => generateVirtualCode(src);
const code = (src: string): string => gen(src).code;

/** A verbatim (author) mapping vs. an injected (synthetic) one. */
const isSynth = (m: CodeMapping): boolean => m.generatedLengths !== undefined;

test("generated helper collisions preserve authored text and source mapping boundaries", () => {
  const result = gen(COLLIDING_HELPERS);
  for (const [name] of GENERATED_HELPER_EXPRESSIONS) {
    const alias = result.code.match(
      new RegExp(`declare const (\\w+): typeof import\\("@unworklet/core"\\)\\.${name};`),
    )?.[1];
    expect(alias, name).toBeDefined();
    expect(alias).not.toBe(name);
    expect(result.code).toContain(`${alias}(`);
    expect(result.code).toContain(`const ${name} = (a: number, b = 0) => a + b;`);
  }
  expect(result.code).toContain("mul(1, 2) + __uwk_mul + __uwk_mul_1 + __uwk_mul_2");
  for (const mapping of result.mappings) {
    const generated = mapping.generatedOffsets[0]!;
    if (isSynth(mapping)) {
      expect(mapping.lengths).toEqual([0]);
      expect(mapping.data.navigation).toBeUndefined();
      expect(mapping.data.verification).toBe(true);
    } else {
      const source = mapping.sourceOffsets[0]!;
      const length = mapping.lengths[0]!;
      expect(result.code.slice(generated, generated + length)).toBe(
        COLLIDING_HELPERS.slice(source, source + length),
      );
    }
  }
});

/** Map a source offset through the FULL (verbatim) mappings to a generated offset. */
function toGenerated(result: VirtualCodeResult, sourceOffset: number): number {
  for (const m of result.mappings) {
    if (isSynth(m)) continue;
    const so = m.sourceOffsets[0]!;
    const len = m.lengths[0]!;
    if (sourceOffset >= so && sourceOffset < so + len) {
      return m.generatedOffsets[0]! + (sourceOffset - so);
    }
  }
  return -1;
}

// ───────────────────────── operator desugaring ──────────────────────────────

test("arithmetic operators lower to the chain primitive call", () => {
  expect(code(mono("", `out.ch(0)[i] = input.ch(0)[i] + 1;`))).toContain(
    "out.ch(0).at(i).write(add(input.ch(0).at(i), 1))",
  );
  expect(code(mono("", `out.ch(0)[i] = input.ch(0)[i] * 2;`))).toContain(
    "write(mul(input.ch(0).at(i), 2))",
  );
  expect(code(mono("", `out.ch(0)[i] = input.ch(0)[i] - 3;`))).toContain(
    "sub(input.ch(0).at(i), 3)",
  );
  expect(code(mono("", `out.ch(0)[i] = input.ch(0)[i] / 4;`))).toContain(
    "div(input.ch(0).at(i), 4)",
  );
  expect(code(mono("", `out.ch(0)[i] = input.ch(0)[i] % 5;`))).toContain(
    "mod(input.ch(0).at(i), 5)",
  );
});

test("the exponent operator lowers to pow; number ** number stays JavaScript", () => {
  expect(code(mono("", `out.ch(0)[i] = input.ch(0)[i] ** 2;`))).toContain(
    "write(pow(input.ch(0).at(i), 2))",
  );
  expect(code(mono("", `out.ch(0)[i] = input.ch(0)[i] * 2 ** 3;`))).toContain(
    "mul(input.ch(0).at(i), 2 ** 3)",
  );
});

test("precedence is preserved by nesting, left-associative", () => {
  expect(code(mono("", `out.ch(0)[i] = input.ch(0)[i] * 2 + 1;`))).toContain(
    "add(mul(input.ch(0).at(i), 2), 1)",
  );
  expect(code(mono("", `out.ch(0)[i] = input.ch(0)[i] - 1 - 2;`))).toContain(
    "sub(sub(input.ch(0).at(i), 1), 2)",
  );
});

test("comparison operators lower; != negates eq", () => {
  expect(code(mono("", `out.ch(0)[i] = input.ch(0)[i] > 0 ? 1 : 0;`))).toContain(
    "gt(input.ch(0).at(i), 0)",
  );
  expect(code(mono("", `out.ch(0)[i] = input.ch(0)[i] >= 0 ? 1 : 0;`))).toContain("gte(");
  expect(code(mono("", `out.ch(0)[i] = input.ch(0)[i] <= 0 ? 1 : 0;`))).toContain("lte(");
  expect(code(mono("", `out.ch(0)[i] = input.ch(0)[i] < 0 ? 1 : 0;`))).toContain("lt(");
  const ne = code(mono("const s = state.bool(false).named();", `s.write(input.ch(0)[i] != 0);`));
  expect(ne).toContain("not(eq(input.ch(0).at(i), 0))");
});

test("unary minus and logical not lower; ternary lowers to select", () => {
  expect(code(mono("", `out.ch(0)[i] = -input.ch(0)[i];`))).toContain("neg(input.ch(0).at(i))");
  const tern = code(
    mono("", `out.ch(0)[i] = input.ch(0)[i] > 0 ? input.ch(0)[i] : -input.ch(0)[i];`),
  );
  expect(tern).toContain(
    "select(gt(input.ch(0).at(i), 0), input.ch(0).at(i), neg(input.ch(0).at(i)))",
  );
  const bnot = code(mono("const b = state.bool(false).named();", `out.ch(0)[i] = !b ? 1 : 0;`));
  expect(bnot).toContain("not(b.read())");
});

test("unary plus on a DSP value lowers to its operand; on a number it stays", () => {
  const c = code(
    mono(
      "const s = state.f32(0).named();\nconst K = 3;\n",
      `out.ch(0)[i] = +input.ch(0)[i] * +K + +s;`,
    ),
  );
  expect(c).toContain("add(mul(input.ch(0).at(i), +K), s.read())");
});

test("number op number is NOT lowered (stays build-time JS)", () => {
  const c = code(mono("", `out.ch(0)[i] = input.ch(0)[i] * (2 + 3);`));
  expect(c).toContain("mul(input.ch(0).at(i), (2 + 3))");
  expect(c).not.toContain("add(2, 3)");
});

// ───────────────────────── index access desugaring ──────────────────────────

test("index read lowers by object kind: channel/param → at, buffer → read", () => {
  expect(code(mono("", `out.ch(0)[i] = input.ch(0)[i];`))).toContain("input.ch(0).at(i)");
  expect(
    code(
      mono(
        'const g = param.f32({ default: 1, min: 0, max: 4, automationRate: "a-rate" });',
        `out.ch(0)[i] = g[i];`,
      ),
    ),
  ).toContain("g.at(i)");
  expect(
    code(mono("const buf = state.buffer.f32({ size: 8 }).named();", `out.ch(0)[i] = buf[i];`)),
  ).toContain("buf.read(i)");
});

test("index write lowers: output channel → at().write(), buffer → write()", () => {
  expect(code(mono("", `out.ch(0)[i] = input.ch(0)[i];`))).toContain(
    "out.ch(0).at(i).write(input.ch(0).at(i))",
  );
  const buf = code(
    mono("const buf = state.buffer.f32({ size: 8 }).named();", `buf[i] = input.ch(0)[i];`),
  );
  expect(buf).toContain("buf.write(i, input.ch(0).at(i))");
});

test("a non-DSL element access is left verbatim (real array indexing untouched)", () => {
  const c = code(mono("const arr = [1, 2, 3];", `out.ch(0)[i] = input.ch(0)[i] * arr[0];`));
  expect(c).toContain("arr[0]");
  expect(c).not.toContain("arr.at(0)");
  expect(c).not.toContain("arr.read(0)");
});

// ───────────────────────── bare state read desugaring ───────────────────────

test("a bare state read in a value position lowers to .read(); a write stays explicit", () => {
  const c = code(
    mono(
      "const env = state.f32(0).named();",
      `out.ch(0)[i] = max(env, 0.5); env.write(env * 0.99);`,
    ),
  );
  expect(c).toContain("max(env.read(), 0.5)"); // call-arg value position reads
  expect(c).toContain("env.write(mul(env.read(), 0.99))"); // operand reads; the write target stays
});

test("$prev is cast to the method's slot scalar (the concrete type the build lowers it to)", () => {
  const src = `const onepole = defineSubgraph((coef: Node<"f32">) => ({
  process: (x: Node<"f32">) => coef * x + (1 - coef) * $prev,
}));
const input = audioInput({ channels: 1, name: "main" });
const out = audioOutput({ channels: 1, name: "main" });
process(() => { forSample((i) => { out.ch(0)[i] = input.ch(0)[i]; }); });`;
  const c = code(src);
  // `$prev` stays author text, wrapped in a cast to its slot scalar (here `f32`, the
  // method's `Node<"f32">` param) so the editor sees the concrete type — the broad
  // ambient `Node<ScalarType>` would draw a bogus operator error against the f32 ops.
  // The user's explicit parens around `(1 - coef)` are preserved verbatim.
  expect(c).toContain('add(mul(coef, x), mul((sub(1, coef)), ($prev as Node<"f32">)))');
});

test("$prev's slot scalar follows an un-annotated operator return, not the param", () => {
  const src = `const sg = defineSubgraph(() => ({
  smooth: (n: Node<"i32">) => f32(n) * 0.5 + $prev * 0.5,
  count: () => $prev + i32(1),
}));
const out = audioOutput({ channels: 1, name: "main" });
const s = instantiate(sg, { name: "s" });
process(() => { forSample((i) => { out.ch(0)[i] = 0; }); });`;
  const c = code(src);
  expect(c).toContain('add(mul(f32(n), 0.5), mul(($prev as Node<"f32">), 0.5))');
  expect(c).toContain('add(($prev as Node<"i32">), i32(1))');
});

test("$prev's slot scalar follows a return annotation, not the param (bool param, f32 return)", () => {
  const src = `const decay = defineSubgraph(() => ({
  run: (trigger: Node<"bool">): Node<"f32"> => select(trigger, f32(1), $prev * 0.95),
}));
const out = audioOutput({ channels: 1, name: "main" });
const d = instantiate(decay, { name: "d" });
process(() => { forSample((i) => { out.ch(0)[i] = 0; }); });`;
  expect(code(src)).toContain('($prev as Node<"f32">)');
});

test("$prev outside any defineSubgraph method is left verbatim (no slot to type it)", () => {
  // A stray `$prev` at module scope is not a feedback site — there is no method slot
  // to give it a scalar, so the IDE leaves it untouched (it stays the ambient Node).
  const c = code(mono("const k = $prev;", `out.ch(0)[i] = input.ch(0)[i];`));
  expect(c).toContain("const k = $prev;");
  expect(c).not.toContain("as Node<");
});

test("a defineSubgraph whose factory is a named reference is scanned without crashing", () => {
  // The factory arrow lives in a separate binding, so the $prev scalar scan finds no
  // inline arrow to walk — it must pass through (the operator sugar still lowers).
  const c = code(`const out = audioOutput({ channels: 1, name: "main" });
const input = audioInput({ channels: 1, name: "main" });
const factory = (k: Node<"f32">) => ({ run: (x: Node<"f32">) => k * x });
const sg = defineSubgraph(factory);
const s = instantiate(sg, f32(0.5), { name: "s" });
process(() => { forSample((i) => { out.ch(0)[i] = s.run(input.ch(0)[i]); }); });`);
  expect(c).toContain("defineSubgraph(factory)");
});

test("a subgraph method object with non-$prev / non-arrow properties is scanned cleanly", () => {
  // The returned object mixes a value property (`gain`) and a method that does NOT
  // use $prev — neither is a feedback site, so the scan skips both and only the
  // operator sugar inside the method lowers.
  const c = code(`const out = audioOutput({ channels: 1, name: "main" });
const input = audioInput({ channels: 1, name: "main" });
const sg = defineSubgraph((k: Node<"f32">) => ({
  gain: k,
  run: (x: Node<"f32">) => k * x,
}));
const s = instantiate(sg, f32(0.5), { name: "s" });
process(() => { forSample((i) => { out.ch(0)[i] = s.run(input.ch(0)[i]); }); });`);
  expect(c).toContain("mul(k, x)");
});

test("a $prev method containing a NESTED defineSubgraph types only its own $prev", () => {
  // `markOwnedPrev` must stop at the nested `defineSubgraph` — the inner method's
  // `$prev` belongs to the inner method, not the outer one. The outer `$prev` is cast
  // to the outer slot scalar; the scan walks past the nested subgraph without error.
  const c = code(`const out = audioOutput({ channels: 1, name: "main" });
const input = audioInput({ channels: 1, name: "main" });
const sg = defineSubgraph((k: Node<"f32">) => ({
  run: (x: Node<"f32">) => {
    const inner = defineSubgraph(() => ({ step: (y: Node<"f32">) => y + $prev }));
    return x + $prev * k;
  },
}));
const s = instantiate(sg, f32(0.5), { name: "s" });
process(() => { forSample((i) => { out.ch(0)[i] = s.run(input.ch(0)[i]); }); });`);
  expect(c).toContain('as Node<"f32">');
  expect(c).toContain("defineSubgraph");
});

// ───────────────────────── guarded emit (if-sugar shape 3) ──────────────────

test("a guarded emit rewrites `.emit(` to `.emitIf(true, ` (payload kept, desugared)", () => {
  const src = `const out = audioOutput({ channels: 1, name: "main" });
const input = audioInput({ channels: 1, name: "main" });
const ev = event<{ level: number }>({ to: "main", name: "ev" });
process(() => { forSample((i) => {
  if (input.ch(0)[i] > 0) ev.emit({ atSample: i, level: input.ch(0)[i] * 2 });
}); });`;
  const c = code(src);
  // the real guard stays the surrounding `if`; the payload's `* 2` sugar still lowers.
  expect(c).toContain("ev.emitIf(true, { atSample: i, level: mul(input.ch(0).at(i), 2) })");
  expect(c).not.toContain("ev.emit(");
});

test("a bare `.emit(` outside a DSP-guarded if is left verbatim", () => {
  // No enclosing DSP `if`, so it is not the lowering's guarded-emit shape — the IDE
  // leaves it untouched (it stays the same `Property 'emit'` the build would reject).
  const c = code(
    mono(
      "const ev = event<{ x: number }>({ to: 'main', name: 'ev' });",
      `ev.emit({ atSample: i, x: f32(1) });`,
    ),
  );
  expect(c).toContain("ev.emit({");
  expect(c).not.toContain("emitIf");
});

test("an `.emit(` that is NOT a bare statement (used as a value) is left verbatim", () => {
  // Inside a DSP-guarded `if`, but the emit result is consumed (assigned), so its
  // parent is not an expression statement — the guarded-emit rewrite must not fire.
  const c = code(`const out = audioOutput({ channels: 1, name: "main" });
const input = audioInput({ channels: 1, name: "main" });
const ev = event<{ level: number }>({ to: "main", name: "ev" });
const sink = state.f32(0).named("sink");
process(() => { forSample((i) => {
  if (input.ch(0)[i] > 0) sink.write(f32(ev.emit({ atSample: i, level: f32(1) })));
}); });`);
  expect(c).toContain("ev.emit(");
  expect(c).not.toContain("emitIf");
});

test("a guarded block mixing an emit with a non-emit statement is left verbatim", () => {
  // The build's `detectEmits` rejects a then-branch that is not all-emits (it throws
  // `uwk-unsupported-if`), so the IDE must NOT rewrite the emit — it stays verbatim
  // (and keeps its `Property 'emit'` error) rather than silently type-checking.
  const c = code(`const out = audioOutput({ channels: 1, name: "main" });
const input = audioInput({ channels: 1, name: "main" });
const ev = event<{ level: number }>({ to: "main", name: "ev" });
const s = state.f32(0).named("s");
process(() => { forSample((i) => {
  if (input.ch(0)[i] > 0) { ev.emit({ atSample: i, level: f32(1) }); s.write(f32(1)); }
}); });`);
  expect(c).toContain("ev.emit({");
  expect(c).not.toContain("emitIf");
});

// ───────────────────────── auto-name (S9) for type-checking ─────────────────

test("no-arg .named() is filled with the binding name", () => {
  expect(code(mono("const env = state.f32(0).named();", `out.ch(0)[i] = env;`))).toContain(
    'state.f32(0).named("env")',
  );
});

test("an event with no name gets one injected into its options", () => {
  const c = code(`const taps = event({ from: "main" });
const out = audioOutput({ channels: 1, name: "main" });
process(() => { taps.onReceive(() => {}); forSample((i) => { out.ch(0)[i] = 0; }); });`);
  expect(c).toContain('event({ name: "taps", from: "main" })');
});

test("event.midi with no options object gets a name object injected", () => {
  const c = code(`const m = event.midi();
const out = audioOutput({ channels: 1, name: "main" });
process(() => { forSample((i) => { out.ch(0)[i] = 0; }); });`);
  expect(c).toContain('event.midi({ name: "m" })');
});

test("an explicit name is never overwritten by auto-name", () => {
  const c = code(
    mono(
      `const g = param.f32({ default: 1, min: 0, max: 4, automationRate: "a-rate" }).named("custom");`,
      `out.ch(0)[i] = g[i];`,
    ),
  );
  expect(c).toContain('.named("custom")');
  expect(c).not.toContain('.named("custom").named');
});

test("an explicit name on an event — even quoted — is not duplicated", () => {
  const c = code(`const taps = event({ "name": "explicit", from: "main" });
const out = audioOutput({ channels: 1, name: "main" });
process(() => { taps.onReceive(() => {}); forSample((i) => { out.ch(0)[i] = 0; }); });`);
  expect(c).toContain('event({ "name": "explicit", from: "main" })');
  expect(c).not.toContain('name: "taps"');
});

// ───────────────────────── build-time (non-DSL) pass-through ────────────────

test("a build-time ternary and a prefix-minus on a literal stay as JavaScript", () => {
  // `48000 > 0` is number-vs-number (the forSample index `i` IS a Node, so a
  // comparison against it WOULD lower — a build-time condition must use plain numbers).
  const c = code(mono("", `const k = 48000 > 0 ? 1 : 2; out.ch(0)[i] = input.ch(0)[i] * -2 * k;`));
  expect(c).toContain("48000 > 0 ? 1 : 2"); // number condition → not a select
  expect(c).toContain("mul(mul(input.ch(0).at(i), -2), k)"); // dsp multiply lowers; -2 literal stays
});

test("a plain (non-buffer/non-output) array element write is left verbatim", () => {
  const c = code(mono("const arr = [0, 0, 0];", `arr[0] = i;`));
  expect(c).toContain("arr[0] = i;");
  expect(c).not.toContain("arr.write");
  expect(c).not.toContain("arr.at");
});

test("declaration shapes auto-name skips (multi-declarator, destructure, no-init) pass through", () => {
  const src = `const A = 1, B = 2;
const [first] = [10, 20];
let later;
const input = audioInput({ channels: 1, name: "main" });
const out = audioOutput({ channels: 1, name: "main" });
process(() => { forSample((i) => { out.ch(0)[i] = input.ch(0)[i] * A; }); });`;
  const c = code(src);
  expect(c).toContain("const A = 1, B = 2;");
  expect(c).toContain("const [first] = [10, 20];");
  expect(c).toContain("let later;");
  expect(c).toContain("mul(input.ch(0).at(i), A)");
});

// ───────────────────────── module wrapping ──────────────────────────────────

test("the virtual module shadows the Node `process` global and is a module", () => {
  const c = code(mono("", `out.ch(0)[i] = input.ch(0)[i];`));
  const prefix = c.slice(0, c.indexOf("const input ="));
  expect(prefix).toContain("\ndeclare function process(callback: () => void): void;\n");
  expect(c.trimEnd().endsWith("export {};")).toBe(true);
});

// ───────────────────────── mapping invariants ───────────────────────────────

test("every verbatim mapping reproduces the author source byte-for-byte", () => {
  const src = mono(
    "const env = state.f32(0).named();",
    `out.ch(0)[i] = input.ch(0)[i] * 2 + env; env.write(env * 0.99);`,
  );
  const result = gen(src);
  for (const m of result.mappings) {
    if (isSynth(m)) {
      // injected glue: a zero-width source anchor with its own generated length
      expect(m.lengths[0]).toBe(0);
      expect(m.generatedLengths?.[0]).toBeGreaterThan(0);
      continue;
    }
    const srcText = src.slice(m.sourceOffsets[0]!, m.sourceOffsets[0]! + m.lengths[0]!);
    const genText = result.code.slice(
      m.generatedOffsets[0]!,
      m.generatedOffsets[0]! + m.lengths[0]!,
    );
    expect(genText).toBe(srcText);
  }
});

test("generated offsets are non-decreasing (a valid forward source map)", () => {
  const result = gen(mono("", `out.ch(0)[i] = input.ch(0)[i] * 2;`));
  let last = -1;
  for (const m of result.mappings) {
    expect(m.generatedOffsets[0]!).toBeGreaterThanOrEqual(last);
    last = m.generatedOffsets[0]!;
  }
});

test("a source identifier maps to the same identifier text in the generated code", () => {
  const src = mono(
    'const gain = param.f32({ default: 1, min: 0, max: 4, automationRate: "a-rate" });',
    `out.ch(0)[i] = input.ch(0)[i] * gain[i];`,
  );
  const result = gen(src);
  // the `gain` use inside the body (the last occurrence) must map to `gain` in the output
  const useOffset = src.lastIndexOf("gain[i]");
  const g = toGenerated(result, useOffset);
  expect(g).toBeGreaterThanOrEqual(0);
  expect(result.code.startsWith("gain", g)).toBe(true);
});

test("comments and whitespace between tokens are preserved verbatim", () => {
  const src = mono("", `// keep me\n    out.ch(0)[i] = input.ch(0)[i]; // trailing`);
  const c = code(src);
  expect(c).toContain("// keep me");
  expect(c).toContain("// trailing");
});

test.each(["emit", "emitIf"])("a shorthand state payload is read for %s", (method) => {
  const args = method === "emitIf" ? "true, " : "";
  const result = code(
    mono(
      'const peak = state.f32(0);\nconst ev = event<{ peak: number }>({ to: "main", name: "ev" });',
      `ev.${method}(${args}{ atSample: i, peak });`,
    ),
  );
  expect(result).toContain("peak: { peak }.peak.read()");
});

test("a shorthand state payload keeps a navigable reference to the state", () => {
  const src = mono(
    'const peak = state.f32(0);\nconst ev = event<{ peak: number }>({ to: "main", name: "ev" });',
    "ev.emitIf(true, { peak });",
  );
  const result = gen(src);
  const shorthand = src.indexOf("{ peak }") + "{ ".length;
  const covering = result.mappings.filter(
    (m) => m.sourceOffsets[0] === shorthand && m.lengths[0] === "peak".length,
  );
  expect(covering).toHaveLength(1);
  const generated = covering[0]!.generatedOffsets[0]!;
  expect(result.code.slice(generated - "peak: { ".length, generated + "peak }".length)).toBe(
    "peak: { peak }",
  );
  expect(covering[0]!.data.navigation).toBe(true);
});

test.each(["const copy = { peak };", "consume({ peak });", "logger.info({ peak });"])(
  "a state shorthand outside an event payload remains an object value: %s",
  (body) => {
    const result = code(mono("const peak = state.f32(0);", body));
    expect(result).toContain(body);
    expect(result).not.toContain(".peak.read()");
  },
);

test("a JavaScript-guarded event emit remains authored control flow", () => {
  const result = code(
    mono(
      'const ev = event<{ level: number }>({ to: "main", name: "ev" });',
      "if (true) ev.emit({ atSample: i, level: f32(1) });",
    ),
  );
  expect(result).toContain("if (true) ev.emit(");
  expect(result).not.toContain("emitIf");
});

test("authoring names the file imports or declares at module scope are not redeclared", () => {
  const result = code(`import type { Node } from "@unworklet/core";
import { event as ev, f32 } from "@unworklet/core";
import * as core from "@unworklet/core";
import defaultExport from "./other.ts";
import legacy = require("./legacy.cjs");
const [out, { input }] = [audioOutput({ channels: 1 }), { input: 1 }];
function abs() {}
class min {}
enum max {}
namespace clamp {}
interface State {}
type ctx = number;
process(() => {});`);
  const prefix = result.slice(0, result.indexOf("import type"));
  for (const name of [
    "Node",
    "ev",
    "f32",
    "core",
    "defaultExport",
    "legacy",
    "out",
    "input",
    "abs",
    "min",
    "max",
    "clamp",
    "State",
  ]) {
    expect(prefix, name).not.toMatch(new RegExp(`(const|function|type) ${name}\\b`));
  }
  // `type ctx` is a type: the value `ctx` is still declared, `event` was imported under an alias.
  expect(prefix).toContain("declare const ctx:");
  expect(prefix).toContain("declare const event:");
  expect(prefix).toContain("declare const mul:");
  expect(prefix).toContain("declare function process(");
});

test.each([
  'import "./side-effect.ts";\nexport default function () {}\ndeclare module "virtual" {}',
  "export default class {}",
])("unnamed module-scope declarations bind no authoring name: %s", (source) => {
  const result = code(`${source}\nprocess(() => {});`);
  expect(result).toContain("declare const mul:");
  expect(result).toContain("type Node<");
});

test("a bare Node defaults its type argument", () => {
  expect(code("const x = 1;")).toMatch(
    /type Node<T extends [^>]*= import\("@unworklet\/core"\)\.ScalarType>/,
  );
});

test("sugar over a subgraph imported from a sibling file desugars when the source path is given", () => {
  // Inside this package so the sibling's `@unworklet/core` resolves like a consumer's.
  const dir = mkdtempSync(path.join(import.meta.dirname, "../../.uwk-sibling-"));
  try {
    writeFileSync(
      path.join(dir, "voice.uwk.ts"),
      "export const voice = defineSubgraph(() => ({ tick: () => f32(0.25) }));",
    );
    const src = `import { voice } from "./voice.uwk.ts";
const out = audioOutput({ channels: 1, name: "main" });
const v = instantiate(voice, { name: "v" });
process(() => forSample((i) => { out.ch(0)[i] = v.tick() * 2; }));`;
    const result = generateVirtualCode(src, { sourcePath: path.join(dir, "synth.uwk.ts") });
    expect(result.code).toContain("mul(v.tick(), 2)");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

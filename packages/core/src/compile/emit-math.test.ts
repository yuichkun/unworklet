/**
 * Accuracy of the shared math functions behind `sin`, `cos`, `tan` and `tanh`,
 * against JavaScript's `Math` on the same f32 input.
 *
 * Each test renders a processor that maps every input sample through one
 * function and reads the output PCM. The emitted WASM replaces a non-finite
 * output sample with 0, so each result is written twice: its value (0 when not
 * finite) on channel 0 and its kind (finite / NaN / +Inf / -Inf) on channel 1.
 */

import { expect, test } from "vite-plus/test";

import { DEFAULT_RENDER_QUANTUM_SIZE } from "../dsl/constants.ts";
import { audioInput, audioOutput } from "../dsl/declarations.ts";
import { forSample } from "../dsl/loop.ts";
import { cos, eq, not, or, select, sin, tan, tanh } from "../dsl/primitives.ts";
import { defineProcessor } from "../processor.ts";
import type { Node } from "../types.ts";
import { render } from "../__tests__/behavior/render.ts";

const NON_FINITE = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];

/** Each of `xs`, rounded to f32, through `fn` in the emitted WASM, non-finite results included. */
async function run(fn: (x: Node<"f32">) => Node<"f32">, xs: readonly number[]): Promise<number[]> {
  const blocks = Math.ceil(xs.length / DEFAULT_RENDER_QUANTUM_SIZE);
  const input = new Float32Array(blocks * DEFAULT_RENDER_QUANTUM_SIZE);
  input.set(xs);
  const proc = defineProcessor(() => {
    const samples = audioInput({ channels: 1, name: "main" });
    const out = audioOutput({ channels: 2, name: "main" });
    return {
      process: () => {
        forSample((i) => {
          const r = fn(samples.ch(0).at(i));
          const nan = not(eq(r, r));
          const posInf = eq(r, Number.POSITIVE_INFINITY);
          const negInf = eq(r, Number.NEGATIVE_INFINITY);
          out
            .ch(0)
            .at(i)
            .write(select(or(nan, or(posInf, negInf)), 0, r));
          out
            .ch(1)
            .at(i)
            .write(select(nan, 1, select(posInf, 2, select(negInf, 3, 0))));
        });
      },
    };
  });
  const { outputs } = await render(proc, { blocks, inputs: { main: [input] } });
  const [values, kinds] = outputs.main!;
  return xs.map((_, k) => (kinds![k] === 0 ? values![k]! : NON_FINITE[kinds![k]! - 1]!));
}

const absolute = (got: number, want: number): number => Math.abs(got - want);
const relative = (got: number, want: number): number => Math.abs(got - want) / Math.abs(want);

/** The first five inputs whose result is further than `bound` from `want`, measured by `error`. */
function misses(
  xs: readonly number[],
  got: readonly number[],
  want: (x: number) => number,
  error: (got: number, want: number) => number,
  bound: number,
): string[] {
  return xs
    .flatMap((x, k) => {
      const expected = want(Math.fround(x));
      return error(got[k]!, expected) <= bound
        ? []
        : [`x = ${Math.fround(x)}: got ${got[k]}, want ${expected}`];
    })
    .slice(0, 5);
}

/** `count` magnitudes spread evenly over the decades from 10^lo to 10^hi, alternating in sign. */
const logSpread = (count: number, lo: number, hi: number): number[] =>
  Array.from(
    { length: count },
    (_, k) => (k % 2 === 0 ? 1 : -1) * 10 ** (lo + ((hi - lo) * k) / count),
  );

/** `count` points stepping by `step` from `start`. */
const grid = (count: number, start: number, step: number): number[] =>
  Array.from({ length: count }, (_, k) => start + k * step);

test("sin and cos stay within 4e-6 of Math.sin and Math.cos for |x| up to 1e9", async () => {
  const xs = [
    ...grid(20001, -4 * Math.PI, (8 * Math.PI) / 20000),
    ...logSpread(100000, -3, 9),
    12345.6,
    1e5,
    -1e5,
    1e9,
    -1e9,
    1e6,
    1e7,
    100000024,
    -100000024,
  ];
  expect(misses(xs, await run((x) => sin(x), xs), Math.sin, absolute, 4e-6)).toEqual([]);
  expect(misses(xs, await run((x) => cos(x), xs), Math.cos, absolute, 4e-6)).toEqual([]);
});

test("sin and cos stay within [-1, 1] for every finite input, however large", async () => {
  const xs = [...logSpread(20000, 9, 38.5), 1e12, -1e12, 3.4e38, -3.4e38];
  const outside = (got: readonly number[]): string[] =>
    xs
      .flatMap((x, k) => (Math.abs(got[k]!) <= 1 + 4e-6 ? [] : [`x = ${x}: ${got[k]}`]))
      .slice(0, 5);
  expect(outside(await run((x) => sin(x), xs))).toEqual([]);
  expect(outside(await run((x) => cos(x), xs))).toEqual([]);
});

test("tan stays within 1e-5 relative of Math.tan across (-π/2, π/2), up to 1e-6 from the poles", async () => {
  const halfPi = Math.PI / 2;
  const xs = [
    ...grid(3141, -1.5695, 1e-3),
    ...[1e-1, 1e-2, 1e-3, 1e-4, 1e-5, 1e-6].flatMap((d) => [halfPi - d, d - halfPi]),
  ];
  expect(misses(xs, await run((x) => tan(x), xs), Math.tan, relative, 1e-5)).toEqual([]);
});

test("tanh stays within 3e-6 relative of Math.tanh, tiny arguments included", async () => {
  const xs = [
    ...logSpread(20000, -38, 1.3),
    ...grid(2000, -0.9995, 1e-3),
    0.2499999,
    0.25,
    0.2500001,
    -0.25,
    1e-40,
    -1e-45,
  ];
  expect(misses(xs, await run((x) => tanh(x), xs), Math.tanh, relative, 3e-6)).toEqual([]);
});

test("NaN and infinite inputs give what Math gives, and tanh keeps the sign of zero", async () => {
  const xs = NON_FINITE;
  expect(await run((x) => sin(x), xs)).toEqual(xs.map(Math.sin));
  expect(await run((x) => cos(x), xs)).toEqual(xs.map(Math.cos));
  expect(await run((x) => tan(x), xs)).toEqual(xs.map(Math.tan));
  const tanhXs = [...xs, 0, -0];
  expect(await run((x) => tanh(x), tanhXs)).toEqual(tanhXs.map(Math.tanh));
});

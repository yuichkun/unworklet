/**
 * Black-box behavior: `eq` on two `Node<"bool">` operands, which `.uwk.ts`
 * reaches through `a == b` / `a != b`. Observed only through output PCM.
 */

import { expect, test } from "vite-plus/test";

import { audioInput, audioOutput } from "../../dsl/declarations.ts";
import { forSample } from "../../dsl/loop.ts";
import { eq, not, select } from "../../dsl/primitives.ts";
import { defineProcessor } from "../../processor.ts";
import type { Node } from "../../types.ts";

import { render } from "./render.ts";

/** One `fn(a > 0, b > 0)` per sample, as 1 / 0. */
async function compare(
  fn: (a: Node<"bool">, b: Node<"bool">) => Node<"bool">,
  a: number[],
  b: number[],
): Promise<number[]> {
  const proc = defineProcessor(() => {
    const input = audioInput({ channels: 2, name: "main" });
    const out = audioOutput({ channels: 1, name: "main" });
    return {
      process: () => {
        forSample((i) => {
          const r = fn(input.ch(0).at(i).gt(0), input.ch(1).at(i).gt(0));
          out
            .ch(0)
            .at(i)
            .write(select(r, 1, 0));
        });
      },
    };
  });
  const left = new Float32Array(128);
  const right = new Float32Array(128);
  left.set(a);
  right.set(b);
  const { outputs } = await render(proc, { inputs: { main: [left, right] } });
  return Array.from(outputs.main![0]!.subarray(0, a.length));
}

const eqBool = eq as unknown as (a: Node<"bool">, b: Node<"bool"> | boolean) => Node<"bool">;

test("eq on two bools is 1 exactly when they agree", async () => {
  expect(await compare(eqBool, [0, 1, 0, 1], [0, 0, 1, 1])).toEqual([1, 0, 0, 1]);
});

test("not(eq(a, b)) on two bools is 1 exactly when they differ", async () => {
  expect(await compare((a, b) => not(eqBool(a, b)), [0, 1, 0, 1], [0, 0, 1, 1])).toEqual([
    0, 1, 1, 0,
  ]);
});

test("eq compares a bool with a boolean literal", async () => {
  expect(await compare((a) => eqBool(a, true), [0, 1], [0, 0])).toEqual([0, 1]);
});

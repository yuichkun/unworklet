/**
 * Black-box behavior: every output sample starts each `process()` call at 0, as
 * a native AudioWorkletProcessor's output arrays do, so a sample the processor
 * does not write in a quantum is silent rather than the previous quantum's
 * value. Observed only through output PCM.
 */

import { expect, test } from "vite-plus/test";

import { audioOutput } from "../../dsl/declarations.ts";
import { forSample } from "../../dsl/loop.ts";
import "../../dsl/primitives.ts";
import { defineProcessor } from "../../processor.ts";

import { render } from "./render.ts";

test("a click written once every 300 samples appears only at those samples", async () => {
  const proc = defineProcessor(() => {
    const out = audioOutput({ channels: 2, name: "main" });
    return {
      process: () => {
        forSample((i, everyNSamples) => {
          everyNSamples(300, () => out.ch(1).at(i).write(1));
        });
      },
    };
  });
  const { outputs } = await render(proc, { blocks: 8 });
  const hits = (ch: Float32Array): number[] => [...ch].flatMap((v, k) => (v === 0 ? [] : [k]));
  expect(hits(outputs.main![1]!)).toEqual([0, 300, 600, 900]);
  expect(hits(outputs.main![0]!)).toEqual([]);
});

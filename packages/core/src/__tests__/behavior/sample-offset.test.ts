/**
 * Black-box behavior: a runtime `Node<"i32">` sample offset on an audio input,
 * audio output or `param` `.at()` saturates to `[0, renderQuantumSize - 1]`,
 * like a runtime buffer index, instead of trapping or touching a neighboring
 * channel, port or state. Observed only through output PCM.
 */

import { expect, test } from "vite-plus/test";

import { DEFAULT_RENDER_QUANTUM_SIZE } from "../../dsl/constants.ts";
import { f32 } from "../../dsl/constructors.ts";
import { audioInput, audioOutput, param, state } from "../../dsl/declarations.ts";
import { forSample } from "../../dsl/loop.ts";
import "../../dsl/primitives.ts";
import { defineProcessor } from "../../processor.ts";

import { render } from "./render.ts";

const N = DEFAULT_RENDER_QUANTUM_SIZE;

test("an input read before sample 0 or past the last sample reads the nearest sample of its own channel", async () => {
  const proc = defineProcessor(() => {
    const input = audioInput({ channels: 2, name: "main" });
    const out = audioOutput({ channels: 2, name: "main" });
    return {
      process: () => {
        forSample((i) => {
          out
            .ch(0)
            .at(i)
            .write(input.ch(1).at(i.sub(1)));
          out
            .ch(1)
            .at(i)
            .write(input.ch(0).at(i.add(1)));
        });
      },
    };
  });
  const left = Float32Array.from({ length: N }, (_, k) => k + 1);
  const right = Float32Array.from({ length: N }, (_, k) => -(k + 1));
  const { outputs } = await render(proc, { blocks: 2, inputs: { main: [left, right] } });
  const [delayed, ahead] = outputs.main!;
  expect(delayed![0]).toBe(-1);
  expect(delayed![1]).toBe(-1);
  expect(delayed![N - 1]).toBe(-(N - 1));
  expect(ahead![0]).toBe(2);
  expect(ahead![N - 2]).toBe(N);
  expect(ahead![N - 1]).toBe(N);
});

test("a param read before sample 0 reads sample 0 instead of trapping", async () => {
  const proc = defineProcessor(() => {
    const gain = param
      .f32({ default: 0.5, min: 0, max: 1, automationRate: "a-rate" })
      .named("gain");
    const out = audioOutput({ channels: 1, name: "main" });
    return {
      process: () => {
        forSample((i) =>
          out
            .ch(0)
            .at(i)
            .write(gain.at(i.sub(1))),
        );
      },
    };
  });
  const { outputs } = await render(proc, { params: { gain: 0.25 } });
  expect([...outputs.main![0]!]).toEqual(Array<number>(N).fill(0.25));
});

test("an output write past the last sample lands on the last sample and leaves the next state alone", async () => {
  const proc = defineProcessor(() => {
    const out = audioOutput({ channels: 1, name: "main" });
    const level = state.f32(0.25);
    return {
      process: () => {
        forSample((i) => out.ch(0).at(i.add(1)).write(f32(i)));
        out.ch(0).at(0).write(level.read());
      },
    };
  });
  const { outputs } = await render(proc, { blocks: 2 });
  const o = outputs.main![0]!;
  expect(o[0]).toBe(0.25);
  expect(o[N]).toBe(0.25);
  expect(o[1]).toBe(0);
  expect(o[N - 1]).toBe(N - 1);
});

/**
 * A DSL `Node` used in several places is one node object in the captured
 * graph (`const e = x.add(1); e.mul(e)`). These tests pin that such reuse
 * costs linear wasm and compile work in the depth of the reuse, and that the
 * output is bit-identical to the same expression written out without reuse.
 */

import { expect, test } from "vite-plus/test";

import "../dsl/primitives.ts"; // side-effect: register `Node<T>` method forms
import { f32, i64 } from "../dsl/constructors.ts";
import { audioInput, audioOutput, event, param, state } from "../dsl/declarations.ts";
import { forIndex, forSample } from "../dsl/loop.ts";
import { select } from "../dsl/primitives.ts";
import { defineProcessor } from "../processor.ts";
import { splat, sumLanes, vec4 } from "../simd.ts";
import type { Node } from "../types.ts";
import { render } from "../__tests__/behavior/render.ts";
import type { AstNode, CapturedGraph } from "./ast.ts";
import { unwrapAst } from "./capture.ts";
import { emit } from "./emit.ts";
import { compile } from "./index.ts";
import { layout, type Layout } from "./layout.ts";

const QUANTUM = 128;

/** Raw IEEE-754 bit patterns, so `-0` / `+0` and every rounding difference count. */
function bits(samples: Float32Array | readonly number[]): number[] {
  const values = Float32Array.from(samples);
  return Array.from(new Uint32Array(values.buffer));
}

/** Without reuse, every call of the returned getter builds a fresh subtree. */
function sharing(reuse: boolean): <T>(make: () => T) => () => T {
  return <T>(make: () => T) => {
    if (!reuse) return make;
    const value = make();
    return () => value;
  };
}

const squaring = (levels: number) =>
  defineProcessor(() => {
    const out = audioOutput({ channels: 1, name: "main" });
    const p = param.f32({ default: 0.999, min: 0, max: 1, automationRate: "a-rate" }).named("p");
    return {
      process: () => {
        forSample((i) => {
          let e = p.at(i).add(0);
          for (let n = 0; n < levels; n++) e = e.mul(e);
          out.ch(0).at(i).write(e);
        });
      },
    };
  });

test("nested reuse grows the wasm linearly in its depth", async () => {
  const size = async (levels: number) => (await compile(squaring(levels))).wasm.length;
  const at12 = await size(12);
  expect(at12).toBeLessThan(1024);
  // A level is one product of two reads of the level below it.
  expect((await size(16)) - at12).toBeLessThanOrEqual(4 * 16);
});

test("compile reads below nested reuse a fixed number of times, whatever its depth", async () => {
  // A stage that walks the expression as a tree reads the innermost operand
  // once per path to it, which doubles with every level.
  const reads = async (levels: number): Promise<number> => {
    let count = 0;
    const processor = defineProcessor(() => {
      const out = audioOutput({ channels: 1, name: "main" });
      const p = param.f32({ default: 0.5, min: 0, max: 1, automationRate: "a-rate" }).named("p");
      // Smaller than a SIMD window, so analyze checks every expression for SIMD use.
      state.buffer.f32({ size: 2 });
      return {
        process: () => {
          forSample((i) => {
            const base = p.at(i).add(0);
            const ast = unwrapAst(base) as AstNode & { kind: "add" };
            const lhs = ast.lhs;
            Object.defineProperty(ast, "lhs", {
              enumerable: true,
              get: () => {
                count++;
                return lhs;
              },
            });
            let e = base;
            for (let n = 0; n < levels; n++) e = e.mul(e);
            out.ch(0).at(i).write(e.sin());
          });
        },
      };
    });
    count = 0;
    await compile(processor);
    return count;
  };
  expect(await reads(16)).toBe(await reads(4));
});

test("a reused value renders bit-identical to the expression written out", async () => {
  const squaringOf = (reuse: boolean) =>
    defineProcessor(() => {
      const input = audioInput({ channels: 1, name: "main" });
      const out = audioOutput({ channels: 1, name: "main" });
      return {
        process: () => {
          forSample((i) => {
            const level = (n: number): Node<"f32"> => {
              if (n === 0) return input.ch(0).at(i).add(0.0625);
              if (!reuse) return level(n - 1).mul(level(n - 1));
              const below = level(n - 1);
              return below.mul(below);
            };
            out.ch(0).at(i).write(level(6));
          });
        },
      };
    });
  const ramp = Float32Array.from({ length: 2 * QUANTUM }, (_, k) => 0.95 + k * 0.00075);
  const rendered = async (reuse: boolean) =>
    (await render(squaringOf(reuse), { blocks: 2, inputs: { main: [ramp] } })).outputs.main![0]!;
  const reused = await rendered(true);
  expect(bits(reused)).toEqual(bits(await rendered(false)));
  expect(reused.every((v) => Number.isFinite(v) && v > 1)).toBe(true);
});

test("a reused oscillator-and-polynomial voice renders bit-identical to its written-out form", async () => {
  const voiceOf = (reuse: boolean) =>
    defineProcessor(() => {
      const out = audioOutput({ channels: 1, name: "main" });
      const rate = param
        .f32({ default: 0.9, min: 0, max: 1, automationRate: "a-rate" })
        .named("rate");
      const phase = state.f32(0);
      return {
        process: () => {
          forSample((i) => {
            const share = sharing(reuse);
            const current = phase.read();
            const next = share(() => current.add(rate.at(i).mul(1 / 64)).frac());
            phase.write(next());
            const lfo = share(() =>
              next()
                .mul(2 * Math.PI)
                .sin()
                .mul(0.5)
                .add(0.5),
            );
            let poly = share(() => lfo().mul(0.1));
            for (let n = 1; n < 8; n++) {
              const lower = poly;
              poly = share(() =>
                lower().add(
                  lfo()
                    .mul(n * 0.05)
                    .mul(lfo()),
                ),
              );
            }
            let y = poly;
            for (let n = 0; n < 4; n++) {
              const lower = y;
              y = share(() => lower().mul(lower()));
            }
            out.ch(0).at(i).write(y());
          });
        },
      };
    });
  const rendered = async (reuse: boolean) =>
    (await render(voiceOf(reuse), { blocks: 2 })).outputs.main![0]!;
  const reused = await rendered(true);
  expect(bits(reused)).toEqual(bits(await rendered(false)));
  expect(new Set(reused).size).toBeGreaterThan(QUANTUM);
});

/** Emit a hand-built graph, run one block, and return the layout and memory. */
async function runOnce(graph: CapturedGraph): Promise<{ lay: Layout; memory: ArrayBuffer }> {
  const lay = layout(graph);
  const wasm = await emit(graph, lay);
  const instance = await WebAssembly.instantiate(
    await WebAssembly.compile(wasm.buffer as ArrayBuffer),
  );
  (instance.exports["process"] as () => void)();
  return { lay, memory: (instance.exports["memory"] as WebAssembly.Memory).buffer };
}

const f32Literal = (value: number): AstNode => ({ kind: "literal", type: "f32", value });

test("a noise draw referenced twice still advances the generator twice", async () => {
  // The DSL captures every `.next()` into a local, so only a hand-built graph
  // can reference the draw itself from two places.
  const draw: AstNode = { kind: "noiseSourceNext", type: "f32", name: "noise" };
  const shifted: AstNode = { kind: "add", type: "f32", lhs: draw, rhs: f32Literal(1) };
  const { lay, memory } = await runOnce({
    declarations: [
      { kind: "audioOutput", name: "main", channels: 1 },
      { kind: "noiseSource", name: "noise", seed: 7 },
    ],
    statements: [
      {
        kind: "forSample",
        stride: 1,
        body: [
          {
            kind: "audioOutWrite",
            portName: "main",
            channel: 0,
            offset: { kind: "loopCounter" },
            value: { kind: "mul", type: "f32", lhs: shifted, rhs: shifted },
          },
        ],
      },
    ],
  });
  let hash = 7;
  const nextNoise = (): number => {
    hash ^= hash << 13;
    hash ^= hash >>> 17;
    hash ^= hash << 5;
    return Math.fround((hash >> 8) * 2 ** -23);
  };
  const expected = Array.from({ length: QUANTUM }, () => {
    const first = Math.fround(nextNoise() + 1);
    return Math.fround(first * Math.fround(nextNoise() + 1));
  });
  const output = new Float32Array(memory, lay.regions.ioScratch.outputs["main"]!, QUANTUM);
  expect(bits(output)).toEqual(bits(expected));
});

test("nested integer max / min / abs / clamp stay linear and match integer arithmetic", async () => {
  const levels = 6;
  const processor = defineProcessor(() => {
    const out = audioOutput({ channels: 4, name: "main" });
    const counter = state.i64(5n);
    return {
      process: () => {
        forSample((i) => {
          const lo = i.neg();
          const hi = i.add(5);
          const start = counter.read();
          counter.write(start.add(i64(1n)));
          let clamped = i;
          let folded = i;
          let limited = i;
          let wide = start;
          for (let n = 0; n < levels; n++) {
            clamped = clamped.mul(-3).add(17).clamp(lo, hi);
            folded = folded.sub(37).abs();
            limited = limited.mul(2).sub(60).max(-50).min(50);
            wide = wide.mul(i64(-3n)).add(i64(11n)).clamp(i64(-1000n), i64(1000n));
          }
          out.ch(0).at(i).write(f32(clamped));
          out.ch(1).at(i).write(f32(folded));
          out.ch(2).at(i).write(f32(limited));
          out.ch(3).at(i).write(f32(wide));
        });
      },
    };
  });
  expect((await compile(processor)).wasm.length).toBeLessThan(2048);

  const expected: number[][] = [[], [], [], []];
  for (let s = 0; s < QUANTUM; s++) {
    let clamped = s;
    let folded = s;
    let limited = s;
    let wide = 5n + BigInt(s);
    for (let n = 0; n < levels; n++) {
      clamped = Math.min(Math.max(17 - 3 * clamped, 0 - s), s + 5);
      folded = Math.abs(folded - 37);
      limited = Math.min(Math.max(2 * limited - 60, -50), 50);
      const next = wide * -3n + 11n;
      wide = next < -1000n ? -1000n : next > 1000n ? 1000n : next;
    }
    expected[0]!.push(clamped);
    expected[1]!.push(folded);
    expected[2]!.push(limited);
    expected[3]!.push(Number(wide));
  }
  const { outputs } = await render(processor);
  expect(outputs.main!.map(bits)).toEqual(expected.map(bits));
});

test("a reused f32x4 value renders bit-identical and stays linear", async () => {
  const lanesOf = (reuse: boolean, levels: number) =>
    defineProcessor(() => {
      const input = audioInput({ channels: 1, name: "main" });
      const out = audioOutput({ channels: 1, name: "main" });
      return {
        process: () => {
          forSample((i) => {
            const level = (n: number): Node<"f32x4"> => {
              if (n === 0) return splat(input.ch(0).at(i)).add(vec4(0.99, 0.995, 1, 1.005));
              if (!reuse) return level(n - 1).mul(level(n - 1));
              const below = level(n - 1);
              return below.mul(below);
            };
            out
              .ch(0)
              .at(i)
              .write(sumLanes(level(levels)));
          });
        },
      };
    });
  const small = Float32Array.from({ length: 2 * QUANTUM }, (_, k) => k * 0.00004);
  const rendered = async (reuse: boolean) =>
    (await render(lanesOf(reuse, 6), { blocks: 2, inputs: { main: [small] } })).outputs.main![0]!;
  const reused = await rendered(true);
  expect(bits(reused)).toEqual(bits(await rendered(false)));
  expect(reused.every((v) => Number.isFinite(v) && v > 2)).toBe(true);
  expect((await compile(lanesOf(true, 12))).wasm.length).toBeLessThan(1024);
});

test("a value shared by both arms of select is read correctly whichever arm is chosen", async () => {
  const processor = defineProcessor(() => {
    const input = audioInput({ channels: 1, name: "main" });
    const out = audioOutput({ channels: 1, name: "main" });
    return {
      process: () => {
        forSample((i) => {
          const x = input.ch(0).at(i).mul(2).sub(1);
          const square = x.mul(x);
          out
            .ch(0)
            .at(i)
            .write(select(x.gt(0), square.add(x), square.sub(x)));
        });
      },
    };
  });
  const signal = Float32Array.from({ length: QUANTUM }, (_, k) => k / (QUANTUM - 1));
  const { outputs } = await render(processor, { inputs: { main: [signal] } });
  const expected = Array.from(signal, (v) => {
    const x = Math.fround(Math.fround(v * 2) - 1);
    const square = Math.fround(x * x);
    return x > 0 ? Math.fround(square + x) : Math.fround(square - x);
  });
  expect(bits(outputs.main![0]!)).toEqual(bits(expected));
});

test("values shared inside forIndex and everyNSamples bodies follow each iteration", async () => {
  const processor = defineProcessor(() => {
    const out = audioOutput({ channels: 2, name: "main" });
    const sum = state.f32(0);
    const held = state.f32(0);
    return {
      process: () => {
        forIndex(4, (j) => {
          const centered = f32(j).add(0.5);
          sum.write(sum.read().add(centered.mul(centered)));
        });
        forSample((i, everyNSamples) => {
          everyNSamples(4, () => {
            const next = f32(i).add(1);
            held.write(next.mul(next));
          });
          out.ch(0).at(i).write(sum.read());
          out.ch(1).at(i).write(held.read());
        });
      },
    };
  });
  const { outputs } = await render(processor, { blocks: 2 });
  // 0.5² + 1.5² + 2.5² + 3.5² = 21 per block.
  expect(Array.from(outputs.main![0]!)).toEqual([
    ...Array<number>(QUANTUM).fill(21),
    ...Array<number>(QUANTUM).fill(42),
  ]);
  expect(Array.from(outputs.main![1]!)).toEqual(
    Array.from({ length: 2 * QUANTUM }, (_, s) => ((s % QUANTUM) - (s % 4) + 1) ** 2),
  );
});

test("values shared inside message and MIDI handlers follow each drained slot", async () => {
  const processor = defineProcessor(() => {
    const out = audioOutput({ channels: 2, name: "main" });
    const control = event<{ value: number }>({ from: "main", name: "control", capacity: 16 });
    const keys = event.midi({ from: "main", name: "keys", capacity: 16 });
    const fromMessages = state.f32(0);
    const fromNotes = state.f32(0);
    return {
      process: () => {
        control.onReceive((data) => {
          const shifted = data.value.add(1);
          fromMessages.write(fromMessages.read().add(shifted.mul(shifted)));
        });
        keys.onEvent("noteOn", (data) => {
          const sum = data.note.add(data.velocity);
          fromNotes.write(fromNotes.read().add(f32(sum.mul(sum))));
        });
        forSample((i) => {
          out.ch(0).at(i).write(fromMessages.read());
          out.ch(1).at(i).write(fromNotes.read());
        });
      },
    };
  });
  const compiled = await compile(processor);
  const instance = await compiled.driver.instantiate();
  const regions = (compiled.memory as unknown as Layout).regions;
  const control = regions.messageRings.slots["control"]!;
  const keys = regions.midiRings.slots["keys"]!;
  const view = new DataView(instance.memory.buffer);
  view.setUint32(control.base, 2, true);
  for (const [index, value] of [2, 5].entries()) {
    const field = control.base + 12 + index * control.slotSize + control.fields[0]!.offsetInSlot;
    view.setFloat32(field, value, true);
  }
  view.setUint32(keys.base, 2, true);
  new Uint8Array(instance.memory.buffer).set(
    [0x90, 60, 100, 0, 0, 0, 0, 0, 0x90, 61, 1, 0, 0, 0, 0, 0],
    keys.base + 12,
  );
  instance.process();
  const first = (channel: number): number => {
    const dest = new Float32Array(QUANTUM);
    instance.readOutput("main", channel, dest);
    return dest[0]!;
  };
  // (2 + 1)² + (5 + 1)² and (60 + 100)² + (61 + 1)².
  expect([first(0), first(1)]).toEqual([45, 29444]);
});

test("a value shared by several statements is evaluated by each of them", async () => {
  const processor = defineProcessor(() => {
    const input = audioInput({ channels: 1, name: "main" });
    const out = audioOutput({ channels: 2, name: "main" });
    return {
      process: () => {
        forSample((i) => {
          const scaled = input.ch(0).at(i).mul(3).sub(1);
          out.ch(0).at(i).write(scaled);
          out.ch(1).at(i).write(scaled.mul(scaled));
        });
      },
    };
  });
  const signal = Float32Array.from({ length: QUANTUM }, (_, k) => k / QUANTUM);
  const { outputs } = await render(processor, { inputs: { main: [signal] } });
  const scaled = Array.from(signal, (v) => Math.fround(Math.fround(v * 3) - 1));
  expect(bits(outputs.main![0]!)).toEqual(bits(scaled));
  expect(bits(outputs.main![1]!)).toEqual(bits(scaled.map((v) => Math.fround(v * v))));
});

const splatOne: AstNode = { kind: "vecSplat", value: f32Literal(1) };
const sharedVector: AstNode = { kind: "vecAdd", lhs: splatOne, rhs: splatOne };
const sharedScalar: AstNode = { kind: "add", type: "f32", lhs: f32Literal(1), rhs: f32Literal(2) };

test.each([
  [
    "a shared vector read in scalar positions",
    { kind: "add", type: "f32", lhs: sharedVector, rhs: sharedVector } as AstNode,
    /f32x4 node 'vecAdd' cannot appear in scalar position/,
  ],
  [
    "a shared vector read as a vector and as a scalar",
    {
      kind: "add",
      type: "f32",
      lhs: { kind: "vecLane", index: 0, value: sharedVector },
      rhs: sharedVector,
    } as AstNode,
    /f32x4 node 'vecAdd' cannot appear in scalar position/,
  ],
  [
    "a shared scalar read in vector positions",
    {
      kind: "vecSumLanes",
      value: { kind: "vecAdd", lhs: sharedScalar, rhs: sharedScalar },
    } as AstNode,
    /expected f32x4 node in vec position, got 'add'/,
  ],
])("%s is still rejected", async (_, value, message) => {
  // Types rule these graphs out; JavaScript callers and hand-built graphs reach
  // the emitter's position checks.
  const graph: CapturedGraph = {
    declarations: [{ kind: "audioOutput", name: "main", channels: 1 }],
    statements: [
      {
        kind: "audioOutWrite",
        portName: "main",
        channel: 0,
        offset: { kind: "literal", type: "i32", value: 0 },
        value,
      },
    ],
  };
  await expect(emit(graph, layout(graph))).rejects.toThrow(message);
});

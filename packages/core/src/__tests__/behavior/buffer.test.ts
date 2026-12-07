/**
 * Black-box behavior: `buffer.<type>` scalar access (Stage 2).
 *
 * Each test builds a real processor through the public DSL surface, renders it
 * via the `compile`+`driver` harness, and asserts on output PCM only. Buffer
 * contents are observed by reading them back out to an `audioOutput` (memory is
 * not inspectable through the driver). Integer / i64 / bool / u8 reads are
 * surfaced through an `f32(...)` / `select(...)` conversion at the output.
 */

import { expect, test } from "vite-plus/test";

import "../../dsl/primitives.ts"; // side-effect: register `Node<T>` method forms
import { audioInput, audioOutput, state } from "../../dsl/declarations.ts";
import { bool, f32, f64, i32, i64 } from "../../dsl/constructors.ts";
import { DEFAULT_RENDER_QUANTUM_SIZE } from "../../dsl/constants.ts";
import { forSample } from "../../dsl/loop.ts";
import { select } from "../../dsl/primitives.ts";
import { defineProcessor } from "../../processor.ts";

import { render } from "./render.ts";

test("buffer.f32 write then read at the same index round-trips the value", async () => {
  const proc = defineProcessor(() => {
    const out = audioOutput({ channels: 1, name: "main" });
    const buf = state.buffer.f32({ size: 128 });
    return {
      process: () => {
        forSample((i) => {
          buf.write(i, f32(i).mul(0.01));
          out.ch(0).at(i).write(buf.read(i));
        });
      },
    };
  });
  const { outputs } = await render(proc);
  for (let k = 0; k < DEFAULT_RENDER_QUANTUM_SIZE; k++) {
    expect(outputs.main![0]![k]).toBeCloseTo(k * 0.01, 5);
  }
});

test("buffer.i32 round-trips an integer value (observed via f32)", async () => {
  const proc = defineProcessor(() => {
    const out = audioOutput({ channels: 1, name: "main" });
    const buf = state.buffer.i32({ size: 128 });
    return {
      process: () => {
        forSample((i) => {
          buf.write(i, i32(42));
          out
            .ch(0)
            .at(i)
            .write(f32(buf.read(i)));
        });
      },
    };
  });
  const { outputs } = await render(proc);
  expect([...outputs.main![0]!]).toEqual(Array<number>(DEFAULT_RENDER_QUANTUM_SIZE).fill(42));
});

test("buffer.i64 round-trips a 64-bit value (observed via i32 → f32)", async () => {
  const proc = defineProcessor(() => {
    const out = audioOutput({ channels: 1, name: "main" });
    const buf = state.buffer.i64({ size: 128 });
    return {
      process: () => {
        forSample((i) => {
          buf.write(i, i64(2n ** 40n + 7n));
          out
            .ch(0)
            .at(i)
            .write(f32(i32(buf.read(i))));
        });
      },
    };
  });
  const { outputs } = await render(proc);
  // 2^40 + 7 wrapped to i32 low 32 bits = 7.
  expect([...outputs.main![0]!]).toEqual(Array<number>(DEFAULT_RENDER_QUANTUM_SIZE).fill(7));
});

test("buffer.f64 round-trips a double value (observed via f32)", async () => {
  const proc = defineProcessor(() => {
    const out = audioOutput({ channels: 1, name: "main" });
    const buf = state.buffer.f64({ size: 128 });
    return {
      process: () => {
        forSample((i) => {
          buf.write(i, 0.5);
          out
            .ch(0)
            .at(i)
            .write(f32(buf.read(i)));
        });
      },
    };
  });
  const { outputs } = await render(proc);
  expect([...outputs.main![0]!]).toEqual(Array<number>(DEFAULT_RENDER_QUANTUM_SIZE).fill(0.5));
});

test("buffer.bool round-trips a boolean (observed via select)", async () => {
  const proc = defineProcessor(() => {
    const out = audioOutput({ channels: 1, name: "main" });
    const buf = state.buffer.bool({ size: 128 });
    return {
      process: () => {
        forSample((i) => {
          buf.write(i, bool(true));
          out
            .ch(0)
            .at(i)
            .write(select(buf.read(i), f32(1), f32(0)));
        });
      },
    };
  });
  const { outputs } = await render(proc);
  expect([...outputs.main![0]!]).toEqual(Array<number>(DEFAULT_RENDER_QUANTUM_SIZE).fill(1));
});

test("buffer.u8 stores the low 8 bits and reads back through Node<i32>", async () => {
  const proc = defineProcessor(() => {
    const out = audioOutput({ channels: 1, name: "main" });
    const buf = state.buffer.u8({ size: 128 });
    return {
      process: () => {
        forSample((i) => {
          // 0x142 = 322; low 8 bits = 0x42 = 66.
          buf.write(i, i32(0x142));
          out
            .ch(0)
            .at(i)
            .write(f32(buf.read(i)));
        });
      },
    };
  });
  const { outputs } = await render(proc);
  expect([...outputs.main![0]!]).toEqual(Array<number>(DEFAULT_RENDER_QUANTUM_SIZE).fill(66));
});

test("buffer.f32 readInterpolated linearly interpolates between two taps", async () => {
  // Fill buf[k] = k (a ramp), then sample it at the fractional position k/2.
  // Linear interpolation of an identity ramp at position p returns p, so the
  // output is the input position itself: out[k] = k/2. (At sample k the taps
  // floor(k/2) and floor(k/2)+1 are already written, both ≤ k.)
  const proc = defineProcessor(() => {
    const out = audioOutput({ channels: 1, name: "main" });
    const buf = state.buffer.f32({ size: 128 });
    return {
      process: () => {
        forSample((i) => {
          buf.write(i, f32(i));
          out
            .ch(0)
            .at(i)
            .write(buf.readInterpolated(f32(i).mul(0.5)));
        });
      },
    };
  });
  const { outputs } = await render(proc);
  for (let k = 0; k < DEFAULT_RENDER_QUANTUM_SIZE; k++) {
    expect(outputs.main![0]![k]).toBeCloseTo(k * 0.5, 4);
  }
});

test("buffer.f64 readInterpolated interpolates in the f64 domain", async () => {
  const proc = defineProcessor(() => {
    const out = audioOutput({ channels: 1, name: "main" });
    const buf = state.buffer.f64({ size: 128 });
    return {
      process: () => {
        forSample((i) => {
          buf.write(i, f64(i)); // buf[k] = k (f64)
          out
            .ch(0)
            .at(i)
            .write(f32(buf.readInterpolated(f32(i).mul(0.5))));
        });
      },
    };
  });
  const { outputs } = await render(proc);
  for (let k = 0; k < DEFAULT_RENDER_QUANTUM_SIZE; k++) {
    expect(outputs.main![0]![k]).toBeCloseTo(k * 0.5, 4);
  }
});

test("buffer.i32 readInterpolated reads the integer tap (frac 0) and surfaces it", async () => {
  const proc = defineProcessor(() => {
    const out = audioOutput({ channels: 1, name: "main" });
    const buf = state.buffer.i32({ size: 128 });
    return {
      process: () => {
        forSample((i) => {
          buf.write(i, i32(i)); // buf[k] = k
          // integer position k → tap k exactly (frac 0); result truncates to i32.
          out
            .ch(0)
            .at(i)
            .write(f32(buf.readInterpolated(f32(i))));
        });
      },
    };
  });
  const { outputs } = await render(proc);
  for (let k = 0; k < DEFAULT_RENDER_QUANTUM_SIZE; k++) {
    expect(outputs.main![0]![k]).toBeCloseTo(k, 4);
  }
});

test("buffer.i64 readInterpolated interpolates a constant-filled buffer to that constant", async () => {
  const proc = defineProcessor(() => {
    const out = audioOutput({ channels: 1, name: "main" });
    const buf = state.buffer.i64({ size: 128 });
    return {
      process: () => {
        forSample((i) => {
          buf.write(i, i64(100n)); // every cell = 100
          out
            .ch(0)
            .at(i)
            .write(f32(i32(buf.readInterpolated(f32(i).mul(0.5)))));
        });
      },
    };
  });
  const { outputs } = await render(proc);
  expect([...outputs.main![0]!]).toEqual(Array<number>(DEFAULT_RENDER_QUANTUM_SIZE).fill(100));
});

test("readInterpolated saturates a runtime position to [0, size - 1] and treats NaN as 0", async () => {
  // a and b are adjacent in memory: an unclamped position past the end of a
  // reads b, and a far one leaves linear memory.
  const positions = [2.5, 1e6, -1, -1e6, 1, 0.5, Infinity, -Infinity, NaN];
  const proc = defineProcessor(() => {
    const input = audioInput({ channels: 1, name: "main" });
    const out = audioOutput({ channels: 1, name: "main" });
    const a = state.buffer.f32({ size: 2 });
    const b = state.buffer.f32({ size: 2 });
    return {
      process: () => {
        a.write(0, 10);
        a.write(1, 20);
        b.write(0, 100);
        b.write(1, 200);
        forSample((i) => {
          out
            .ch(0)
            .at(i)
            .write(a.readInterpolated(input.ch(0).at(i)));
        });
      },
    };
  });
  const x = new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE);
  x.set(positions);
  const { outputs } = await render(proc, { inputs: { main: [x] } });
  expect([...outputs.main![0]!.subarray(0, positions.length)]).toEqual([
    20, 20, 10, 10, 20, 15, 20, 10, 10,
  ]);
});

test("readInterpolated at or past the last position returns the last element exactly", async () => {
  // Interpolating from size - 2 with frac 1 would compute a + (b - a)·1 in
  // f32: [1, 1e-8] would give 0, and [3e38, -3e38] would overflow b - a.
  const proc = defineProcessor(() => {
    const input = audioInput({ channels: 1, name: "main" });
    const out = audioOutput({ channels: 2, name: "main" });
    const a = state.buffer.f32({ size: 2 });
    const b = state.buffer.f32({ size: 2 });
    return {
      process: () => {
        a.write(0, 1);
        a.write(1, 1e-8);
        b.write(0, 3e38);
        b.write(1, -3e38);
        forSample((i) => {
          out
            .ch(0)
            .at(i)
            .write(a.readInterpolated(input.ch(0).at(i)));
          out
            .ch(1)
            .at(i)
            .write(b.readInterpolated(input.ch(0).at(i)));
        });
      },
    };
  });
  const x = new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE);
  x.set([1, 5, Infinity]);
  const { outputs } = await render(proc, { inputs: { main: [x] } });
  expect([...outputs.main![0]!.subarray(0, 3)]).toEqual(Array(3).fill(Math.fround(1e-8)));
  expect([...outputs.main![1]!.subarray(0, 3)]).toEqual(Array(3).fill(Math.fround(-3e38)));
});

test("readInterpolated on a one-element buffer reads that element at any position", async () => {
  const proc = defineProcessor(() => {
    const input = audioInput({ channels: 1, name: "main" });
    const out = audioOutput({ channels: 1, name: "main" });
    const a = state.buffer.f32({ size: 1 });
    const b = state.buffer.f32({ size: 1 });
    return {
      process: () => {
        a.write(0, 7);
        b.write(0, 100);
        forSample((i) => {
          out
            .ch(0)
            .at(i)
            .write(a.readInterpolated(input.ch(0).at(i)));
        });
      },
    };
  });
  const x = new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE);
  x.set([0, 0.5, 3, -2]);
  const { outputs } = await render(proc, { inputs: { main: [x] } });
  expect([...outputs.main![0]!.subarray(0, 4)]).toEqual([7, 7, 7, 7]);
});

test("buffer ring delay: an impulse is delayed by 100 samples", async () => {
  const DELAY = 100;
  const SIZE = 128;
  const proc = defineProcessor(() => {
    const inp = audioInput({ channels: 1, name: "main" });
    const out = audioOutput({ channels: 1, name: "main" });
    const buf = state.buffer.f32({ size: SIZE });
    const head = state.i32(0);
    return {
      process: () => {
        forSample((i) => {
          const h = head.read();
          // read (n - DELAY) mod SIZE = the sample written DELAY samples ago.
          const delayed = buf.read(h.add(i32(SIZE - DELAY)).mod(i32(SIZE)));
          buf.write(h, inp.ch(0).at(i));
          out.ch(0).at(i).write(delayed);
          // advance the write head last (= load-before-store discipline).
          head.write(h.add(i32(1)).mod(i32(SIZE)));
        });
      },
    };
  });
  const input = new Float32Array(DEFAULT_RENDER_QUANTUM_SIZE);
  input[0] = 1;
  const { outputs } = await render(proc, { inputs: { main: [input] } });
  for (let k = 0; k < DEFAULT_RENDER_QUANTUM_SIZE; k++) {
    expect(outputs.main![0]![k]).toBeCloseTo(k === DELAY ? 1 : 0, 6);
  }
});

// Literal index / offset / pos values are range-checked at graph-capture time to
// prevent adjacent-memory access (§3.2; dynamic Node<'i32'> is the caller's responsibility).
test("buffer literal index out of bounds is rejected at graph-capture", () => {
  const build = (body: (buf: ReturnType<typeof state.buffer.f32>) => void): (() => void) => {
    return () =>
      defineProcessor(() => {
        const buf = state.buffer.f32({ size: 8 });
        return { process: () => body(buf) };
      });
  };
  expect(build((buf) => buf.read(-1))).toThrow(/out of range/);
  expect(build((buf) => buf.read(8))).toThrow(/out of range/); // size = 8; index 8 is one past the end
  expect(build((buf) => buf.write(8, f32(1)))).toThrow(/out of range/);
  expect(build((buf) => buf.read(1.5))).toThrow(/out of range/); // non-integer index
  // In-range indices (0 and size-1) must not throw.
  expect(build((buf) => buf.read(0))).not.toThrow();
  expect(build((buf) => buf.read(7))).not.toThrow();
});

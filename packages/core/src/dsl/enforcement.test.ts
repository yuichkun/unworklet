/**
 * Graph-capture-time (Layer 2) enforcement checks (`03-compiler.md` §2.6).
 *
 * These are realtime-safety / surface-contract violations the type system
 * cannot express, rejected during proxy evaluation of the `defineProcessor`
 * body (= `defineProcessor(...)` throws synchronously at capture).
 */

import { expect, test } from "vite-plus/test";

import "../simd.ts"; // side-effect: register the SIMD surface on buffers
import { f32, i32 } from "./constructors.ts";
import { splat, sumLanes } from "../simd.ts";
import { event, audioInput, audioOutput, param, state } from "./declarations.ts";
import { forIndex, forSample } from "./loop.ts";
import { gt } from "./primitives.ts";
import { newCaptureContext, runCapture } from "../compile/capture.ts";
import { compile } from "../compile/index.ts";
import { defineProcessor } from "../processor.ts";
import type { Node, ProcessorBody, TypedArrayFieldRef } from "../types.ts";

// ─────────────────────────────────────────────────────────────────────────
// audio-sample-offset-out-of-range (Q68): JS-literal sample offset outside
// [0, DEFAULT_RENDER_QUANTUM_SIZE - 1] (= 0..127) at an audio I/O / param `.at(k)`.
// ─────────────────────────────────────────────────────────────────────────

test("audioInput .at(literal) above 127 is a capture-time error", () => {
  expect(() =>
    defineProcessor(() => {
      const input = audioInput({ channels: 1, name: "main" });
      const out = audioOutput({ channels: 1, name: "main" });
      return {
        process: () => {
          out.ch(0).at(0).write(input.ch(0).at(128));
        },
      };
    }),
  ).toThrow(/audio-sample-offset-out-of-range/);
});

test("audioOutput .at(negative literal) is a capture-time error", () => {
  expect(() =>
    defineProcessor(() => {
      const out = audioOutput({ channels: 1, name: "main" });
      return {
        process: () => {
          out
            .ch(0)
            .at(-1)
            .write(0 as never);
        },
      };
    }),
  ).toThrow(/audio-sample-offset-out-of-range/);
});

test("param .at(literal) above 127 is a capture-time error", () => {
  expect(() =>
    defineProcessor(() => {
      const out = audioOutput({ channels: 1, name: "main" });
      const g = param.f32({ default: 1, min: 0, max: 1, automationRate: "k-rate" }).named("g");
      return {
        process: () => {
          out.ch(0).at(0).write(g.at(200));
        },
      };
    }),
  ).toThrow(/audio-sample-offset-out-of-range/);
});

test("a non-integer literal sample offset is a capture-time error", () => {
  expect(() =>
    defineProcessor(() => {
      const input = audioInput({ channels: 1, name: "main" });
      const out = audioOutput({ channels: 1, name: "main" });
      return {
        process: () => {
          out.ch(0).at(0).write(input.ch(0).at(3.5));
        },
      };
    }),
  ).toThrow(/audio-sample-offset-out-of-range/);
});

test("boundary offsets 0 and 127 are accepted", () => {
  expect(() =>
    defineProcessor(() => {
      const input = audioInput({ channels: 1, name: "main" });
      const out = audioOutput({ channels: 1, name: "main" });
      return {
        process: () => {
          out.ch(0).at(0).write(input.ch(0).at(0));
          out.ch(0).at(127).write(input.ch(0).at(127));
        },
      };
    }),
  ).not.toThrow();
});

test("the forSample loop-counter `i` offset is unrestricted (no literal check)", () => {
  expect(() =>
    defineProcessor(() => {
      const input = audioInput({ channels: 1, name: "main" });
      const out = audioOutput({ channels: 1, name: "main" });
      return {
        process: () => {
          forSample((i) => {
            out.ch(0).at(i).write(input.ch(0).at(i));
          });
        },
      };
    }),
  ).not.toThrow();
});

// ─────────────────────────────────────────────────────────────────────────
// payload-element-type-mismatch (Q31-c): `buf.copyFrom(payloadField)` whose
// field element type was already sealed to a different type (e.g. read via
// `.at()` = f32, then copied into a buffer.i32). The TS surface prevents the
// well-typed case; this is the Layer 2 backstop when the type binding is
// bypassed.
// ─────────────────────────────────────────────────────────────────────────

test("copyFrom of an f32-sealed payload field into an i32 buffer is a capture-time error", () => {
  expect(() =>
    defineProcessor(() => {
      const dst = state.buffer.i32({ size: 16 });
      const up = event<{ samples: Float32Array }>({ from: "main", name: "up" });
      return {
        process: () => {
          up.onReceive(({ samples }) => {
            samples.at(0); // seals the field element type to f32
            // Bypass the TS binding to exercise the Layer 2 guard.
            dst.copyFrom(samples as unknown as TypedArrayFieldRef<"i32">);
          });
        },
      };
    }),
  ).toThrow(/payload-element-type-mismatch/);
});

// ─────────────────────────────────────────────────────────────────────────
// memory-budget (Q30): the auto-summed declaration memory exceeds the WASM
// 32-bit linear-memory ceiling — compile rejects before emit.
// ─────────────────────────────────────────────────────────────────────────

test("a declaration sum over the 4 GiB ceiling makes compile reject", async () => {
  // 1.2e9 f32 elements × 4 bytes ≈ 4.8 GiB > 4 GiB. layout sizes it (pure
  // arithmetic, no allocation); the memory-budget error fires before emit.
  const proc = defineProcessor(() => {
    const out = audioOutput({ channels: 1, name: "main" });
    state.buffer.f32({ size: 1_200_000_000 });
    return {
      process: () => {
        out
          .ch(0)
          .at(0)
          .write(0 as never);
      },
    };
  });
  await expect(compile(proc)).rejects.toThrow(/memory-budget/);
});

// ─────────────────────────────────────────────────────────────────────────
// handler-field-escape: a message/MIDI handler payload field read outside the
// handler body decodes an unset drain slot at emit time (= silent 0).
// ─────────────────────────────────────────────────────────────────────────

test("a message field read used outside its onReceive handler is rejected", async () => {
  const proc = defineProcessor(() => {
    const out = audioOutput({ channels: 1, name: "main" });
    const m = event<{ slot: number }>({ from: "main", name: "m" });
    let escaped: Node<"f32"> | undefined;
    m.onReceive(({ slot }) => {
      escaped = slot; // a `number` field is `Node<'f32'>` on the f32 wire
    });
    return {
      process: () => {
        forSample((i) => {
          // `escaped` reads the message's drain slot, but here it is outside the
          // handler — emit would read an unset slot pointer (= silent 0).
          out.ch(0).at(i).write(f32(escaped!));
        });
      },
    };
  });
  await expect(compile(proc)).rejects.toThrow(/handler-field-escape/);
});

test("a message field read used inside its onReceive handler compiles (no false escape)", async () => {
  const proc = defineProcessor(() => {
    const out = audioOutput({ channels: 1, name: "main" });
    const m = event<{ slot: number }>({ from: "main", name: "m" });
    const sel = state.named("sel").f32(0);
    m.onReceive(({ slot }) => {
      // Read inside the handler body — the canonical, valid usage.
      sel.write(slot);
    });
    return {
      process: () => {
        forSample((i) => {
          out.ch(0).at(i).write(0);
        });
      },
    };
  });
  const { wasm } = await compile(proc);
  expect(wasm).toBeInstanceOf(Uint8Array);
});

// ─────────────────────────────────────────────────────────────────────────
// simd-buffer-too-small: `loadVec` / `storeVec` on a buffer holding fewer than
// four elements. The index clamp saturates into `[0, size - 4]`, which is empty
// below four elements — every offset would still make the 16-byte access run
// past the buffer into an adjacent memory region.
// ─────────────────────────────────────────────────────────────────────────

test("loadVec with a dynamic offset on a 3-element buffer is a capture-time error", () => {
  expect(() =>
    defineProcessor(() => {
      const out = audioOutput({ channels: 1, name: "main" });
      const buf = state.buffer.f32({ size: 3 });
      return {
        process: () => {
          forSample((i) => {
            out
              .ch(0)
              .at(i)
              .write(sumLanes(buf.loadVec(i)));
          });
        },
      };
    }),
  ).toThrow(/simd-buffer-too-small/);
});

test("storeVec with a dynamic offset on a 3-element buffer is a capture-time error", () => {
  expect(() =>
    defineProcessor(() => {
      const out = audioOutput({ channels: 1, name: "main" });
      const buf = state.buffer.f32({ size: 3 });
      return {
        process: () => {
          forSample((i) => {
            buf.storeVec(i, splat(f32(1)));
            out.ch(0).at(i).write(0);
          });
        },
      };
    }),
  ).toThrow(/simd-buffer-too-small/);
});

test("a 4-element buffer is the smallest that accepts a SIMD lane window", () => {
  expect(() =>
    defineProcessor(() => {
      const out = audioOutput({ channels: 1, name: "main" });
      const buf = state.buffer.f32({ size: 4 });
      return {
        process: () => {
          forSample((i) => {
            buf.storeVec(i, splat(f32(1)));
            out
              .ch(0)
              .at(i)
              .write(sumLanes(buf.loadVec(i)));
          });
        },
      };
    }),
  ).not.toThrow();
});

// ─────────────────────────────────────────────────────────────────────────
// value-type-mismatch: a write, index or offset given a value of another type.
// Emit converts nothing at these positions, so the WASM validator would reject
// the module with a message that names neither the position nor the fix.
// ─────────────────────────────────────────────────────────────────────────

// Each value below is a type error in TypeScript. JavaScript callers, casts and
// the `.uwk.ts` lowering still reach these positions.
const unchecked = (value: unknown): never => value as never;

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const mismatch = (target: string, expected: string, got: string, fix: string): RegExp =>
  new RegExp(
    `^unworklet: ${escape(target)} expects ${expected}, got ${got} — ${escape(fix)}\\. ` +
      `\\(stable ID 'value-type-mismatch'\\)$`,
  );

test.each<[string, () => ProcessorBody, RegExp]>([
  [
    "an f32 value written to an i32 state",
    () => {
      const count = state.i32(0);
      return { process: () => count.write(unchecked(f32(1.5))) };
    },
    mismatch('state "__state_0".write() value', "i32", "f32", "convert it first, e.g. i32(x)"),
  ],
  [
    "a boolean literal written to an f32 state",
    () => {
      const level = state.f32(0);
      return { process: () => level.write(unchecked(true)) };
    },
    mismatch('state "__state_0".write() value', "f32", "bool", "convert it first, e.g. f32(x)"),
  ],
  [
    "a bigint literal written to an f32 state",
    () => {
      const level = state.f32(0);
      return { process: () => level.write(unchecked(5n)) };
    },
    mismatch('state "__state_0".write() value', "f32", "i64", "convert it first, e.g. f32(x)"),
  ],
  [
    "an i32 value written to an i64 state",
    () => {
      const ticks = state.i64(0n).named("ticks");
      return { process: () => ticks.write(unchecked(i32(1))) };
    },
    mismatch(
      'state "ticks".write() value',
      "i64",
      "i32",
      "nothing converts into i64, so compute it from i64 values such as i64(1n)",
    ),
  ],
  [
    "a vector written to an f32 state",
    () => {
      const level = state.f32(0);
      return { process: () => level.write(unchecked(splat(1))) };
    },
    mismatch(
      'state "__state_0".write() value',
      "f32",
      "f32x4",
      "reduce it first, e.g. sumLanes(v) or v.lane(0)",
    ),
  ],
  [
    "an i32 value written to an f32 buffer",
    () => {
      const samples = state.buffer.f32({ size: 4 });
      return { process: () => samples.write(0, unchecked(i32(1))) };
    },
    mismatch('buffer "__buffer_0".write() value', "f32", "i32", "convert it first, e.g. f32(x)"),
  ],
  [
    "an f32 value written to a byte buffer",
    () => {
      const bytes = state.buffer.u8({ size: 4 }).named("bytes");
      return { process: () => bytes.write(0, unchecked(f32(1).add(1))) };
    },
    mismatch('buffer "bytes".write() value', "i32", "f32", "convert it first, e.g. i32(x)"),
  ],
  [
    "an f32 buffer write index",
    () => {
      const samples = state.buffer.f32({ size: 4 });
      return { process: () => samples.write(unchecked(f32(1)), 0) };
    },
    mismatch('buffer "__buffer_0".write() index', "i32", "f32", "convert it first, e.g. i32(x)"),
  ],
  [
    "an f32 buffer read index",
    () => {
      const samples = state.buffer.f32({ size: 4 });
      return { process: () => void samples.read(unchecked(f32(1))) };
    },
    mismatch('buffer "__buffer_0".read() index', "i32", "f32", "convert it first, e.g. i32(x)"),
  ],
  [
    "an f32 vector load offset",
    () => {
      const samples = state.buffer.f32({ size: 4 });
      return { process: () => void samples.loadVec(unchecked(f32(0))) };
    },
    mismatch('buffer "__buffer_0".loadVec() index', "i32", "f32", "convert it first, e.g. i32(x)"),
  ],
  [
    "an f32 vector store offset",
    () => {
      const samples = state.buffer.f32({ size: 4 });
      return { process: () => samples.storeVec(unchecked(f32(0)), splat(1)) };
    },
    mismatch('buffer "__buffer_0".storeVec() index', "i32", "f32", "convert it first, e.g. i32(x)"),
  ],
  [
    "a scalar stored as a vector",
    () => {
      const samples = state.buffer.f32({ size: 4 });
      return { process: () => samples.storeVec(0, unchecked(f32(1))) };
    },
    mismatch(
      'buffer "__buffer_0".storeVec() value',
      "f32x4",
      "f32",
      "pass a vector, e.g. splat(x)",
    ),
  ],
  [
    "an i32 interpolation position",
    () => {
      const table = state.buffer.f32({ size: 4 });
      return { process: () => void table.readInterpolated(unchecked(i32(1))) };
    },
    mismatch(
      'buffer "__buffer_0".readInterpolated() pos',
      "f32",
      "i32",
      "convert it first, e.g. f32(x)",
    ),
  ],
  [
    "an i32 value written to an audio output",
    () => {
      const out = audioOutput({ channels: 1, name: "main" });
      return {
        process: () =>
          out
            .ch(0)
            .at(0)
            .write(unchecked(i32(1))),
      };
    },
    mismatch(
      'audioOutput "main".at(...).write() value',
      "f32",
      "i32",
      "convert it first, e.g. f32(x)",
    ),
  ],
  [
    "a vector written to an audio output",
    () => {
      const out = audioOutput({ channels: 1, name: "main" });
      return {
        process: () =>
          out
            .ch(0)
            .at(0)
            .write(unchecked(splat(1))),
      };
    },
    mismatch(
      'audioOutput "main".at(...).write() value',
      "f32",
      "f32x4",
      "reduce it first, e.g. sumLanes(v) or v.lane(0)",
    ),
  ],
  [
    "an f32 audio output sample offset",
    () => {
      const out = audioOutput({ channels: 1, name: "main" });
      return {
        process: () =>
          out
            .ch(0)
            .at(unchecked(f32(0)))
            .write(0),
      };
    },
    mismatch(
      'audioOutput "main".at(...) sample offset',
      "i32",
      "f32",
      "convert it first, e.g. i32(x)",
    ),
  ],
  [
    "an f32 audio input sample offset",
    () => {
      const input = audioInput({ channels: 1, name: "main" });
      return { process: () => void input.ch(0).at(unchecked(f32(0))) };
    },
    mismatch(
      'audioInput "main".at(...) sample offset',
      "i32",
      "f32",
      "convert it first, e.g. i32(x)",
    ),
  ],
  [
    "an f32 parameter sample offset",
    () => {
      const gain = param
        .f32({ default: 1, min: 0, max: 1, automationRate: "a-rate" })
        .named("gain");
      return { process: () => void gain.at(unchecked(f32(0))) };
    },
    mismatch('param "gain".at(...) sample offset', "i32", "f32", "convert it first, e.g. i32(x)"),
  ],
  [
    "an f32 index into an inbound typed-array field",
    () => {
      const input = event<{ samples: Float32Array }>({ from: "main", name: "input" });
      return {
        process: () => input.onReceive(({ samples }) => void samples.at(unchecked(f32(0)))),
      };
    },
    mismatch(
      'event "input" field "samples".at() index',
      "i32",
      "f32",
      "convert it first, e.g. i32(x)",
    ),
  ],
  [
    "an f32 event emit condition",
    () => {
      const changed = event<{ value: number }>({ to: "main", name: "changed" });
      return { process: () => changed.emitIf(unchecked(f32(1)), { value: 1 }) };
    },
    mismatch('event "changed".emitIf() cond', "bool", "f32", "convert it first, e.g. bool(x)"),
  ],
  [
    "an f32 event emit sample offset",
    () => {
      const changed = event<{ value: number }>({ to: "main", name: "changed" });
      return {
        process: () => changed.emitIf(true, { atSample: unchecked(f32(1)), value: 1 }),
      };
    },
    mismatch('event "changed".emitIf() atSample', "i32", "f32", "convert it first, e.g. i32(x)"),
  ],
  [
    "an f32 typed-array emit length",
    () => {
      const frame = event<{ data: Float32Array }>({ to: "main", name: "frame" });
      const samples = state.buffer.f32({ size: 4 });
      return {
        process: () => frame.emitIf(true, { data: samples, length: unchecked(f32(4)) }),
      };
    },
    mismatch('event "frame".emitIf() length', "i32", "f32", "convert it first, e.g. i32(x)"),
  ],
  [
    "an f32 MIDI emit condition",
    () => {
      const notes = event.midi({ to: "main", name: "notes" });
      return {
        process: () =>
          notes.emitIf(unchecked(f32(1)), {
            type: "noteOn",
            channel: 0,
            note: 60,
            velocity: 100,
            atSample: 0,
          }),
      };
    },
    mismatch('midi port "notes".emitIf() cond', "bool", "f32", "convert it first, e.g. bool(x)"),
  ],
  [
    "an f32 MIDI note",
    () => {
      const notes = event.midi({ to: "main", name: "notes" });
      return {
        process: () =>
          notes.emitIf(true, {
            type: "noteOn",
            channel: 0,
            note: unchecked(f32(60)),
            velocity: 100,
            atSample: 0,
          }),
      };
    },
    mismatch('midi port "notes".emitIf() note', "i32", "f32", "convert it first, e.g. i32(x)"),
  ],
  [
    "an f32 MIDI emit sample offset",
    () => {
      const notes = event.midi({ to: "main", name: "notes" });
      return {
        process: () =>
          notes.emitIf(true, {
            type: "programChange",
            channel: 0,
            program: 1,
            atSample: unchecked(f32(1)),
          }),
      };
    },
    mismatch('midi port "notes".emitIf() atSample', "i32", "f32", "convert it first, e.g. i32(x)"),
  ],
  [
    "an f32 sysex length",
    () => {
      const notes = event.midi({ to: "main", name: "notes" });
      const bytes = state.buffer.u8({ size: 4 });
      return {
        process: () =>
          notes.emitIf(true, {
            type: "sysex",
            data: bytes,
            length: unchecked(f32(4)),
            atSample: 0,
          }),
      };
    },
    mismatch('midi port "notes".emitIf() length', "i32", "f32", "convert it first, e.g. i32(x)"),
  ],
])("%s is rejected at graph capture", (_case, body, message) => {
  expect(() => defineProcessor(body)).toThrow(message);
});

test.each<[string, () => void]>([
  ["a comparison written to an i32 state", () => state.i32(0).write(unchecked(gt(f32(1), 0)))],
  ["an i32 value written to a bool state", () => state.bool(false).write(unchecked(i32(5)))],
  ["a boolean literal written to an i32 state", () => state.i32(0).write(unchecked(true))],
  ["a number literal written to an i64 state", () => state.i64(0n).write(unchecked(5))],
  [
    "a comparison used as a buffer index",
    () => void state.buffer.f32({ size: 4 }).read(unchecked(gt(f32(1), 0))),
  ],
  [
    "an i32 event emit condition",
    () =>
      event<{ value: number }>({ to: "main", name: "changed" }).emitIf(unchecked(i32(1)), {
        value: 1,
      }),
  ],
])("%s still captures", (_case, body) => {
  expect(() => runCapture(newCaptureContext(), body)).not.toThrow();
});

// ─────────────────────────────────────────────────────────────────────────
// illegal-buffer-size: a buffer size that is not a finite number of at least
// one, or a call without the options object. Below 1 the buffer overlaps its
// neighbours, and NaN makes the render trap out of bounds.
// ─────────────────────────────────────────────────────────────────────────

const illegalBufferSize = (detail: string): RegExp =>
  new RegExp(
    `^${escape(`unworklet: buffer "delay" ${detail}. (stable ID 'illegal-buffer-size')`)}$`,
  );

test.each([0, -4, 0.5, Number.NaN, Number.POSITIVE_INFINITY, undefined])(
  "a buffer of size %s is rejected at graph capture",
  (size) => {
    expect(() =>
      defineProcessor(() => {
        state.buffer.named("delay").f32({ size: unchecked(size) });
        return { process: () => {} };
      }),
    ).toThrow(illegalBufferSize(`size expects a finite number of at least 1, got ${String(size)}`));
  },
);

test.each([100, undefined, null])(
  "a buffer declared with %s in place of its options object is rejected at graph capture",
  (options) => {
    expect(() =>
      defineProcessor(() => {
        state.buffer.named("delay").f32(unchecked(options));
        return { process: () => {} };
      }),
    ).toThrow(
      illegalBufferSize(`expects an options object such as { size: 1024 }, got ${String(options)}`),
    );
  },
);

test("a buffer of size 1 is the smallest accepted", () => {
  expect(() =>
    defineProcessor(() => {
      const out = audioOutput({ channels: 1, name: "main" });
      const delay = state.buffer.f32({ size: 1 });
      return {
        process: () =>
          forSample((i) => {
            delay.write(i, f32(0.5));
            out.ch(0).at(i).write(delay.read(i));
          }),
      };
    }),
  ).not.toThrow();
});

// ─────────────────────────────────────────────────────────────────────────
// Handler registration scope: `onReceive` / `onEvent` drain their port once per
// block, so a registration is only valid at the top level of `process` (or a
// method it calls), never inside a loop or another handler body.
// ─────────────────────────────────────────────────────────────────────────

type RegisterSite = "forSample" | "forIndex" | "everyNSamples" | "onReceive" | "onEvent";

const registerInside = (site: RegisterSite, register: () => void): void => {
  const host = event<void>({ from: "main", name: "host" });
  const hostKeys = event.midi({ from: "main", name: "hostKeys" });
  if (site === "forSample") forSample(() => register());
  if (site === "forIndex") forIndex(2, () => register());
  if (site === "everyNSamples") forSample((_i, every) => every(4, () => register()));
  if (site === "onReceive") host.onReceive(() => register());
  if (site === "onEvent") hostKeys.onEvent("cc", () => register());
};

const sites: RegisterSite[] = ["forSample", "forIndex", "everyNSamples", "onReceive", "onEvent"];

test.each(sites)("event(...).onReceive registered inside %s is a capture-time error", (site) => {
  expect(() =>
    defineProcessor(() => {
      const ping = event<void>({ from: "main", name: "ping" });
      const count = state.i32(0);
      return {
        process: () =>
          registerInside(site, () => ping.onReceive(() => count.write(count.read().add(1)))),
      };
    }),
  ).toThrow(
    /event "ping"\.onReceive\(\) inside expression scope[\s\S]*stable ID 'scope-violation'/,
  );
});

test.each(sites)("event.midi(...).onEvent registered inside %s is a capture-time error", (site) => {
  expect(() =>
    defineProcessor(() => {
      const keys = event.midi({ from: "main", name: "keys" });
      const count = state.i32(0);
      return {
        process: () =>
          registerInside(site, () =>
            keys.onEvent("noteOn", () => count.write(count.read().add(1))),
          ),
      };
    }),
  ).toThrow(
    /midi port "keys"\.onEvent\("noteOn"\) inside expression scope[\s\S]*stable ID 'scope-violation'/,
  );
});

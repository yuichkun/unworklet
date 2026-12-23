import { expect, test } from "vite-plus/test";

import { layout } from "../compile/layout.ts";
import type { CapturedGraph } from "../compile/ast.ts";
import { newCaptureContext, runCapture } from "../compile/capture.ts";
import { defineProcessor, defineSubgraph, instantiate } from "../processor.ts";
import type { Node, Param } from "../types.ts";
import { audioInput, audioOutput, param, state, type ParamOptions } from "./declarations.ts";
import { forSample } from "./loop.ts";

const F32_MAX = 3.4028234663852886e38;
const paramNames = (proc: { worklet: { parameterDescriptors: readonly unknown[] } }) =>
  proc.worklet.parameterDescriptors.map((d) => (d as { name: string }).name);
const range = (o: Partial<ParamOptions>): ParamOptions => ({
  default: 0.5,
  min: 0,
  max: 1,
  automationRate: "k-rate",
  ...o,
});

// ─── param names ─────────────────────────────────────────────────────────

test("a param without a name is rejected at graph capture", () => {
  expect(() =>
    defineProcessor(() => {
      param.f32(range({}));
      return { process: () => {} };
    }),
  ).toThrow(/param declared without a name.*'param-missing-name'/s);
});

test("an empty param name is rejected even when given explicitly", () => {
  expect(() =>
    defineProcessor(() => {
      param.f32(range({})).named("");
      return { process: () => {} };
    }),
  ).toThrow(/'param-missing-name'/);
});

test("a param named after its declaration (chain order free) passes", () => {
  const proc = defineProcessor(() => {
    const out = audioOutput({ channels: 1, name: "main" });
    const g = param.f32(range({}));
    g.named("g");
    return { process: () => forSample((i) => out.ch(0).at(i).write(g.at(i))) };
  });
  expect(paramNames(proc)).toEqual(["g"]);
});

test.each([
  ["pre-hoc .named", () => param.named("g").f32(range({}))],
  ["post-hoc .named", () => param.f32(range({})).named("g")],
  ["pre-hoc .expose", () => param.expose({ name: "g" }).f32(range({}))],
  ["post-hoc .expose", () => param.f32(range({})).expose({ name: "g" })],
])("a duplicate param name via %s is rejected at graph capture", (_, second) => {
  expect(() =>
    defineProcessor(() => {
      param.f32(range({ default: 0.1 })).named("g");
      second();
      return { process: () => {} };
    }),
  ).toThrow(/duplicate param declaration name "g".*'duplicate-param-name'/s);
});

test("renaming a param to its own name is not a collision", () => {
  expect(() =>
    defineProcessor(() => {
      param.f32(range({})).named("g").named("g").expose({ name: "g", snapshot: "transient" });
      return { process: () => {} };
    }),
  ).not.toThrow();
});

test("a param-declaring subgraph instantiated twice reports the duplicate name", () => {
  const voice = defineSubgraph(() => {
    const level = param.f32(range({})).named("level");
    return { tick: (i: Node<"i32">) => level.at(i) };
  });
  expect(() =>
    defineProcessor(() => {
      instantiate(voice, { name: "a" });
      instantiate(voice, { name: "b" });
      return { process: () => {} };
    }),
  ).toThrow(/duplicate param declaration name "level".*subgraph/s);
});

test("a processor param passed to two subgraph instances is shared", () => {
  const voice = defineSubgraph((level: Param) => ({ tick: (i: Node<"i32">) => level.at(i) }));
  const proc = defineProcessor(() => {
    const out = audioOutput({ channels: 2, name: "main" });
    const level = param.f32(range({})).named("level");
    const a = instantiate(voice, level, { name: "a" });
    const b = instantiate(voice, level, { name: "b" });
    return {
      process: () =>
        forSample((i) => {
          out.ch(0).at(i).write(a.tick(i));
          out.ch(1).at(i).write(b.tick(i));
        }),
    };
  });
  expect(paramNames(proc)).toEqual(["level"]);
});

// ─── param ranges ────────────────────────────────────────────────────────

test.each([
  ["default below min", range({ default: 0, min: 20, max: 20000 })],
  ["default above max", range({ default: 2 })],
  ["min above max", range({ default: 0.5, min: 1, max: 0 })],
  ["NaN default", range({ default: Number.NaN })],
  ["infinite default", range({ default: Infinity, max: Infinity })],
  ["NaN min", range({ min: Number.NaN })],
  ["NaN max", range({ max: Number.NaN })],
  ["non-number default", range({ default: "0.5" as unknown as number })],
])("a param with %s is rejected at graph capture", (_, options) => {
  expect(() =>
    defineProcessor(() => {
      param.named("p").f32(options);
      return { process: () => {} };
    }),
  ).toThrow(/param "p".*'illegal-param-range'/s);
});

test("the range error states the declared range", () => {
  expect(() =>
    defineProcessor(() => {
      param.named("freq").f32(range({ default: 0, min: 20, max: 20000 }));
      return { process: () => {} };
    }),
  ).toThrow(/param "freq" default 0 is outside \[20, 20000\]/);
  expect(() =>
    defineProcessor(() => {
      param.f32(range({ default: 2 })).named("late");
      return { process: () => {} };
    }),
  ).toThrow(/unworklet: param default 2 is outside \[0, 1\]/);
});

test("default equal to min or max is accepted", () => {
  expect(() =>
    defineProcessor(() => {
      param.f32(range({ default: 0 })).named("lo");
      param.f32(range({ default: 1 })).named("hi");
      param.f32(range({ default: 3, min: 3, max: 3 })).named("fixed");
      return { process: () => {} };
    }),
  ).not.toThrow();
});

test("an infinite min / max becomes the widest AudioParam range", () => {
  const ctx = newCaptureContext();
  runCapture(ctx, () => {
    param.f32(range({ default: 0, min: -Infinity, max: Infinity })).named("free");
    param.f32(range({ default: 0.5, min: 0, max: Infinity })).named("pos");
    param.f32(range({ default: 0, min: -1e39, max: 1e39 })).named("wide");
  });
  expect(ctx.declarations.map((d) => d.kind === "param" && [d.min, d.max])).toEqual([
    [-F32_MAX, F32_MAX],
    [0, F32_MAX],
    [-F32_MAX, F32_MAX],
  ]);
});

// ─── audio port names ────────────────────────────────────────────────────

test.each([
  ["audioInput", () => audioInput({ channels: 1, name: "main" })],
  ["audioOutput", () => audioOutput({ channels: 1, name: "main" })],
] as const)("a duplicate %s name is rejected at graph capture", (kind, declare) => {
  expect(() =>
    defineProcessor(() => {
      declare();
      declare();
      return { process: () => {} };
    }),
  ).toThrow(
    new RegExp(`duplicate ${kind} declaration name "main".*'duplicate-audio-port-name'`, "s"),
  );
});

test("an input and an output may share a name", () => {
  expect(() =>
    defineProcessor(() => {
      audioInput({ channels: 1, name: "main" });
      audioOutput({ channels: 1, name: "main" });
      return { process: () => {} };
    }),
  ).not.toThrow();
});

// ─── .ch(c) channel range ────────────────────────────────────────────────

test.each([1, -1, 0.5, 1000, Number.NaN])(
  "audioOutput .ch(%s) on a mono port is rejected at graph capture",
  (c) => {
    expect(() =>
      defineProcessor(() => {
        const out = audioOutput({ channels: 1, name: "main" });
        return { process: () => forSample((i) => out.ch(c).at(i).write(0.5)) };
      }),
    ).toThrow(
      new RegExp(
        `audioOutput "main" \\.ch\\(${String(c).replace(".", "\\.")}\\).*\\[0, 0\\].*'audio-channel-out-of-range'`,
        "s",
      ),
    );
  },
);

test("audioInput .ch(c) past the declared channels is rejected at graph capture", () => {
  expect(() =>
    defineProcessor(() => {
      const a = audioInput({ channels: 2, name: "a" });
      const out = audioOutput({ channels: 1, name: "main" });
      return { process: () => forSample((i) => out.ch(0).at(i).write(a.ch(2).at(i))) };
    }),
  ).toThrow(/audioInput "a" \.ch\(2\).*\[0, 1\].*'audio-channel-out-of-range'/s);
});

test("every declared channel is reachable through .ch(c)", () => {
  expect(() =>
    defineProcessor(() => {
      const a = audioInput({ channels: 3, name: "a" });
      const out = audioOutput({ channels: 3, name: "main" });
      return {
        process: () =>
          forSample((i) => {
            for (let c = 0; c < 3; c++) out.ch(c).at(i).write(a.ch(c).at(i));
          }),
      };
    }),
  ).not.toThrow();
});

// ─── fractional buffer size ──────────────────────────────────────────────

test("a fractional buffer size holds floor(size) elements everywhere", () => {
  let handleSize = 0;
  const proc = defineProcessor((ctx) => {
    const comb = state.buffer
      .f32({ size: (1116 * ctx.sampleRate) / 44100 })
      .expose({ name: "comb", snapshot: "persistent" });
    const after = state.buffer.f32({ size: 4 }).named("after");
    handleSize = comb.size;
    return {
      process: () => {
        comb.write(0, 1);
        after.write(0, 1);
      },
    };
  });
  expect(handleSize).toBe(1214);
  const { buffers } = layout(proc.graph as unknown as CapturedGraph).regions;
  expect(buffers.lengths).toEqual({ comb: 1214, after: 4 });
  // The next region starts on an element boundary.
  expect(buffers.slots.after! - buffers.slots.comb!).toBe(1214 * 4);
});

test("a literal index past floor(size) is rejected for a fractional size", () => {
  expect(() =>
    defineProcessor(() => {
      const b = state.buffer.f32({ size: 4.5 });
      return { process: () => b.write(4, 1) };
    }),
  ).toThrow(/index is out of range \[0, 4\)/);
});

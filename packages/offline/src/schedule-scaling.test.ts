/**
 * Scheduling cost: each scheduled event or message is placed once, so the
 * schedule adds work in proportion to its length, not to quanta × entries.
 * Other suites share the machine, so the test compares a render with a long
 * schedule against the same render with none rather than against a time budget.
 */

import type { MidiEvent } from "@unworklet/core";
import { audioOutput, defineProcessor, event, forSample, state } from "@unworklet/core";
import { expect, test } from "vite-plus/test";

import { renderOffline, type RenderOfflineConfig } from "./index.ts";

const receiver = defineProcessor(() => {
  const midi = event.midi({ from: "main", name: "midi" });
  const add = event<{ v: number }>({ from: "main", name: "add" });
  const received = state.f32(0);
  const out = audioOutput({ channels: 1, name: "main" });
  return {
    process: () => {
      midi.onEvent("noteOn", () => received.write(received.read().add(1)));
      add.onReceive(({ v }) => received.write(received.read().add(v)));
      forSample((i) => out.ch(0).at(i).write(received.read()));
    },
  };
});

const SAMPLE_RATE = 48000;
const QUANTA = 7500;
const ENTRIES = 5000;

/** Fastest of a few renders, so one descheduled run cannot decide the comparison. */
async function fastestRenderMs(config: RenderOfflineConfig): Promise<number> {
  let fastest = Infinity;
  for (let run = 0; run < 3; run++) {
    const start = performance.now();
    await renderOffline(receiver, config);
    fastest = Math.min(fastest, performance.now() - start);
  }
  return fastest;
}

test("a long schedule costs per entry, not per quantum × entry", async () => {
  const bare = { sampleRate: SAMPLE_RATE, duration: (QUANTA * 128) / SAMPLE_RATE };
  const noteOn: MidiEvent = { type: "noteOn", channel: 0, note: 60, velocity: 100 };
  const scheduled: RenderOfflineConfig = {
    ...bare,
    events: Array.from({ length: ENTRIES }, (_, k) => ({
      name: "midi",
      atSample: Math.floor((k * QUANTA * 128) / ENTRIES),
      payload: noteOn,
    })),
    messages: Array.from({ length: ENTRIES }, (_, k) => ({
      name: "add",
      payload: { v: 1 },
      atQuantum: Math.floor((k * QUANTA) / ENTRIES),
    })),
  };
  const rendered = await renderOffline(receiver, scheduled);
  expect(rendered.outputs.main![0]!.at(-1)).toBe(2 * ENTRIES);
  const bareMs = await fastestRenderMs(bare);
  const scheduledMs = await fastestRenderMs(scheduled);
  // Placing each entry once keeps this near 1; rescanning the whole schedule at
  // every quantum puts it near 50.
  expect(scheduledMs / bareMs).toBeLessThan(5);
}, 60_000);

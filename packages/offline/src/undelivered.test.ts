/**
 * Scheduled `config.events` / `config.messages` a render cannot deliver. A
 * fractional quantum index is rejected before rendering; an entry outside the
 * rendered quanta, or one a full ring evicts, is counted in
 * `result.diagnostics` instead of disappearing.
 */

import type { MidiEvent } from "@unworklet/core";
import { audioOutput, defineProcessor, event, f32, forSample, state } from "@unworklet/core";
import { expect, test } from "vite-plus/test";

import { renderOffline } from "./index.ts";

const noteOn = (note: number): MidiEvent => ({ type: "noteOn", channel: 0, note, velocity: 100 });

/** Channel 0 counts received notes; channel 1 sums received message values. */
const receiver = defineProcessor(() => {
  const midi = event.midi({ from: "main", name: "midi", capacity: 16 });
  const add = event<{ v: number }>({ from: "main", name: "add", capacity: 16 });
  const notes = state.i32(0);
  const sum = state.f32(0);
  const out = audioOutput({ channels: 2, name: "main" });
  return {
    process: () => {
      midi.onEvent("noteOn", () => notes.write(notes.read().add(1)));
      add.onReceive(({ v }) => sum.write(sum.read().add(v)));
      forSample((i) => {
        out.ch(0).at(i).write(f32(notes.read()));
        out.ch(1).at(i).write(sum.read());
      });
    },
  };
});

test("a render that delivers every scheduled entry reports none undelivered", async () => {
  const result = await renderOffline(receiver, {
    sampleRate: 48000,
    duration: 256 / 48000,
    events: [{ name: "midi", atSample: 255, payload: noteOn(60) }],
    messages: [{ name: "add", payload: { v: 1 }, atQuantum: 1 }],
  });
  expect(result.outputs.main![0]![255]).toBe(1);
  expect(result.outputs.main![1]![255]).toBe(1);
  expect(result.diagnostics.undeliveredEvents).toBe(0);
  expect(result.diagnostics.undeliveredMessages).toBe(0);
});

test("entries scheduled outside the rendered quanta are counted, not delivered", async () => {
  const result = await renderOffline(receiver, {
    sampleRate: 48000,
    duration: 128 / 48000,
    events: [
      { name: "midi", atSample: 128, payload: noteOn(1) },
      { name: "midi", atSample: -1, payload: noteOn(2) },
      { name: "midi", atSample: Number.NaN, payload: noteOn(3) },
      { name: "midi", atSample: 127, payload: noteOn(4) },
    ],
    messages: [
      { name: "add", payload: { v: 1 }, atQuantum: 1 },
      { name: "add", payload: { v: 2 }, atQuantum: -1 },
      { name: "add", payload: { v: 4 }, atQuantum: 0 },
    ],
  });
  expect(result.outputs.main![0]![127]).toBe(1);
  expect(result.outputs.main![1]![127]).toBe(4);
  expect(result.diagnostics.undeliveredEvents).toBe(3);
  expect(result.diagnostics.undeliveredMessages).toBe(2);
});

test("entries a full ring evicts within one quantum are counted; the newest `capacity` arrive", async () => {
  const result = await renderOffline(receiver, {
    sampleRate: 48000,
    duration: 128 / 48000,
    events: Array.from({ length: 40 }, (_, k) => ({
      name: "midi",
      atSample: k,
      payload: noteOn(k),
    })),
    messages: Array.from({ length: 20 }, (_, k) => ({ name: "add", payload: { v: k } })),
  });
  expect(result.outputs.main![0]![0]).toBe(16);
  // Messages 0..3 are evicted; 4..19 arrive.
  expect(result.outputs.main![1]![0]).toBe(184);
  expect(result.diagnostics.undeliveredEvents).toBe(24);
  expect(result.diagnostics.undeliveredMessages).toBe(4);
});

test("a message with a fractional atQuantum is rejected instead of never arriving", async () => {
  await expect(
    renderOffline(receiver, {
      sampleRate: 48000,
      duration: 512 / 48000,
      messages: [{ name: "add", payload: { v: 1 }, atQuantum: 1.5 }],
    }),
  ).rejects.toThrow(/message "add" has atQuantum 1\.5/);
});

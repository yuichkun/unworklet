/**
 * Browser e2e: worklet→main events and MIDI emitted while a ring has no
 * subscriber are dropped on both transports, and an idle typed-array event
 * does not cost the audio thread in proportion to its reserved content.
 * `postmessage/unsubscribed-egress.test.ts` runs the same file on the fallback.
 */

import { expect, test } from "vite-plus/test";

import { createNode } from "../../index.ts";
import sparse from "./fixtures/sparse.processor.ts?worklet";
import typedIdle from "./fixtures/typed-idle.processor.ts?worklet";

const SAMPLE_RATE = 48_000;
const QUANTUM_SECONDS = 128 / SAMPLE_RATE;

const frames = (n: number): Promise<void> =>
  new Promise<void>((resolve) => {
    const step = (left: number): void =>
      left === 0 ? resolve() : void requestAnimationFrame(() => step(left - 1));
    step(n);
  });

// Lets postMessage frames from the finished render reach main before subscribing.
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 200));

test("events and MIDI emitted before the first subscriber are not delivered to it", async () => {
  const ctx = new OfflineAudioContext({
    numberOfChannels: 1,
    length: 128 * 64,
    sampleRate: SAMPLE_RATE,
  });
  const node = await createNode(ctx, sparse);
  node.outputs.main!.connect(ctx.destination);
  await ctx.startRendering();
  await settle();
  const beats: number[] = [];
  const notes: number[] = [];
  node.events.beat!.on((p) => beats.push(Number((p as Record<string, unknown>).block)));
  node.midi.notes!.onEvent("noteOn", (e) => notes.push(e.note));
  await frames(5);
  expect({ beats, notes }).toEqual({ beats: [], notes: [] });
  expect(node.events.beat!.diagnostics.overflowCount()).toBe(0);
  expect(node.midi.notes!.diagnostics.overflowCount()).toBe(0);
  node.dispose();
});

test("emits during a gap with no subscribers are not delivered on resubscribe", async () => {
  const ctx = new OfflineAudioContext({
    numberOfChannels: 1,
    length: 128 * 64,
    sampleRate: SAMPLE_RATE,
  });
  const node = await createNode(ctx, sparse);
  node.outputs.main!.connect(ctx.destination);
  const first: number[] = [];
  const firstNotes: number[] = [];
  const offBeat = node.events.beat!.on((p) =>
    first.push(Number((p as Record<string, unknown>).block)),
  );
  const offNote = node.midi.notes!.onEvent("noteOn", (e) => firstNotes.push(e.note));
  const atFifteen = ctx.suspend(15 * QUANTUM_SECONDS);
  const rendering = ctx.startRendering();
  await atFifteen;
  await expect.poll(() => ({ first, firstNotes })).toEqual({ first: [10], firstNotes: [60] });
  offBeat();
  offNote();
  const atForty = ctx.suspend(40 * QUANTUM_SECONDS);
  await ctx.resume();
  await atForty;
  await settle();
  const second: number[] = [];
  const secondNotes: number[] = [];
  node.events.beat!.on((p) => second.push(Number((p as Record<string, unknown>).block)));
  node.midi.notes!.onEvent("noteOn", (e) => secondNotes.push(e.note));
  await frames(5);
  expect({ second, secondNotes }).toEqual({ second: [], secondNotes: [] });
  await ctx.resume();
  await rendering;
  node.dispose();
});

test("idle typed-array and sysex outputs render two seconds faster than realtime", async () => {
  const ctx = new OfflineAudioContext({
    numberOfChannels: 1,
    length: SAMPLE_RATE * 2,
    sampleRate: SAMPLE_RATE,
  });
  const node = await createNode(ctx, typedIdle);
  node.outputs.main!.connect(ctx.destination);
  // Subscribed, so the transport publishes these rings every quantum.
  node.events.frame!.on(() => {});
  node.midi.sysex!.onEvent("sysex", () => {});
  const started = performance.now();
  await ctx.startRendering();
  const elapsed = performance.now() - started;
  node.dispose();
  expect(elapsed).toBeLessThan(2000);
}, 60_000);

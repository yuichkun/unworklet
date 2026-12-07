# Testing unworklet processors

Test stack: render with `@unworklet/offline` (`renderOffline` = the deterministic
Node oracle) → assert with `@unworklet/test` matchers + signal/MIDI/time helpers.
**USE these matchers — never hand-roll audio assertions.** Do not loop samples to
compute RMS/peak/NaN/latency/FFT yourself; the named matchers are exact and report
the failure for you. Plain matcher functions throw on failure under any runner; an
optional `expect(...).to…()` chain form is available via one side-effect import.

The processor under test is authored in `.uwk.ts` (PRIMARY / recommended form — see
`dsl.md`) or in the `.processor.ts` core method API (`defineProcessor`; the secondary
explicit alternative — see `dsl.md`). Either way it reduces to a
`CompiledProcessor` you feed to `renderOffline`.

## Package specifiers (exact)

Cite `packages/test/package.json` (exports `.` + `./extend`), `packages/offline/package.json` (exports `.`).

- `@unworklet/offline` → `renderOffline`, `encodeWav`, `decodeWav` (+ types).
  `encodeWav(channels, sampleRate, { bitDepth? })` writes 32-bit float by default,
  bit-exact; an integer `bitDepth` (`"8"` / `"16"` / `"24"` / `"32"`) stores
  `sample × 2^(bits − 1)`, rounded and clamped (8-bit unsigned around 128), the
  scale `expectAudioMatchesGolden` divides by. `decodeWav` returns integer PCM as
  the stored integers and float PCM (including `WAVE_FORMAT_EXTENSIBLE` IEEE float) as its values. ([cite: packages/offline/src/encodeWav.ts :: `function toIntegerPcm(`])
- `@unworklet/test` → all plain matchers + `sine` / `midi` / etc. helpers.
- `@unworklet/test/extend` → side-effect import; registers the 19 chain matchers via `expect.extend`.
- `@unworklet/test` peer-deps `vitest@^3 || ^4` and `@unworklet/core` (it imports `expect` from `vitest`).
- Processor source: `@unworklet/core` `defineProcessor` (`.processor.ts`), or a `.uwk.ts` lowered to a `CompiledProcessor` via `lowerToProcessor` from `@unworklet/lang/browser` ([cite: packages/lang/src/browser.ts :: `export function lowerToProcessor(`]).

`lowerToProcessor` in Node and the browser runtime compiler preserve named aliases
and namespace imports from `@unworklet/core`, such as `import { f32 as value }`
and `import * as dsp`; other runtime imports require the bundler build path or
Node's `loadUwkProcessor`.

## Import `expect` / `test`

Cite `packages/test/README.md`, [cite: examples/demo/src/examples.render.test.ts :: `import { expect, test } from "vite-plus/test";`], [cite: packages/test/src/index.test.ts :: `import { expect, test } from "vite-plus/test";`].

- Plain matchers need NO `expect.extend` and NO special `expect` — they throw `Error`
  and the runner reports it. Import `test` from your runner:
  - stock vitest consumer: `import { test } from "vitest";`
  - this Vite+ repo: `import { expect, test } from "vite-plus/test";`
- Chain form: add once `import "@unworklet/test/extend";` (ideally a setupFile).
  Two type augmentations ship: `declare module "vitest"` ([cite: packages/test/src/extend.ts :: `declare module "vitest" {`])
  AND `declare module "@vitest/expect"` ([cite: packages/test/src/extend.ts :: `declare module "@vitest/expect" {`]). Stock vitest re-exports
  `Assertion` from `@vitest/expect`, so a `vitest`-only augmentation would type-check
  as a fresh unused interface; the `@vitest/expect` one is what actually makes
  `expect(...).toBeCloseToArray(...)` etc. resolve. Both are shipped, so consumers on
  stock vitest 4 get the chain-method types automatically. The Vite+ fork bridges the
  same types via dev-only `packages/test/src/fork-assertion.d.ts` (`declare module
"vite-plus/test"`, NOT shipped).

  Because that augmentation has to resolve `@vitest/expect`, it is a **required
  peer** of `@unworklet/test`, not an optional one. npm installs it for you; under
  pnpm or Yarn PnP, where a dependency's dependencies are not visible to siblings,
  add it explicitly (`pnpm add -D @vitest/expect`) or the shipped types fail with
  `TS2664: Invalid module name in augmentation`.

```ts
// vitest.setup.ts
import "@unworklet/test/extend";
// vitest.config.ts
import { defineConfig } from "vitest/config";
export default defineConfig({ test: { setupFiles: ["./vitest.setup.ts"] } });
```

## `renderOffline` — the Node oracle

[cite: packages/offline/src/index.ts :: `export async function renderOffline<`] (signature), [cite: packages/offline/src/index.ts :: `export type RenderOfflineConfig =`] (config), [cite: packages/offline/src/index.ts :: `export type RenderOfflineResult =`] (result).

```ts
import { renderOffline } from "@unworklet/offline";
function renderOffline<C>(
  processor: CompiledProcessor<C>, // defineProcessor(...) OR lowerToProcessor(uwkSource)
  config: RenderOfflineConfig,
): Promise<RenderOfflineResult>; // ASYNC — await it
```

`RenderOfflineConfig`:

- `sampleRate: number` — finite and > 0, else `renderOffline` throws `TypeError`.
- `duration: number` — seconds, finite and ≥ 0 (else `TypeError`); rounded UP to a whole number of render quanta. ([cite: packages/offline/src/index.ts :: `renderOffline duration must be a finite number`])
- `renderQuantumSize?: number` — samples per `process()` call (default 128), as an `AudioContext` created with a `renderSizeHint` renders. The processor is compiled for it (`ctx.renderQuantumSize`); a positive integer, else `compile` throws `TypeError`.
- `inputs?: Record<string, Float32Array[]>` — key = `audioInput({name})` port; value = per-channel arrays. A port given fewer arrays than its `channels` repeats channel 0 in the rest, as the browser up-mixes a mono source.
- `params?: Record<string, number[]>` — key = `param.named(...)`. `[]` / omitted = declared default; length 1 = constant; length > 1 = per-sample automation. Values are clamped to the declared `[min, max]`, as an `AudioParam` clamps them; a `k-rate` param takes one value per quantum, the one at its first sample.
- `messages?: { name: string; payload: unknown; atQuantum?: number }[]` — main→worklet (integer index of the `renderQuantumSize`-sample call, default 0; a fractional index throws).
- `events?: { name: string; payload: unknown; atSample: number }[]` — inbound events / MIDI; `atSample` is ABSOLUTE. Delivered in `atSample` order; entries at the same sample keep their array order.
- `profile?: string`, `restore?: Uint8Array` (initial-state injection + migration).

A `messages` / `events` entry whose `name` matches no declared `event({ from: "main" })` /
`event.midi({ from: "main" })` throws before rendering, wherever it is scheduled.

Duration rounds up to whole quanta of `renderQuantumSize` samples. Durations expressed as an exact
quantum sample count divided by the sample rate retain that count despite floating-point
roundoff. Rounding compares the original duration with that sample-count/rate
boundary, without an epsilon: even the next representable duration above a boundary
rounds up to another quantum.

`RenderOfflineResult`:

- `outputs: Record<string, Float32Array[]>` — per `audioOutput({name})` port.
- `events: { name: string; payload: unknown; atSample: number }[]` — emitted (worklet→main + `midiOutput`). `atSample` is BLOCK-LOCAL (0..renderQuantumSize − 1), NOT absolute. Outbound event and MIDI drains preserve order and terminate across signed 32-bit ring-counter wrap.
- `state: Uint8Array` — end-of-render snapshot blob (persistent slots).
- `sampleRate: number` — carried through from config.
- `renderQuantumSize: number` — samples per call the render ran at.
- `diagnostics.scrubbedSamples: number` — output samples the compiled processor's
  non-finite scrub replaced with 0 (a NaN / ±Inf the DSP produced: `0/0`, `x/0`,
  a runaway accumulator). `0` for a healthy render; assert it when a processor
  divides or feeds back, because the scrubbed output itself looks like clean
  silence.
- `diagnostics.droppedSysexMessages: number` — outbound sysex messages refused
  because the emitted `length` does not fit the destination chunk (1020 bytes)
  or the source `buffer.u8`. `0` unless a processor asks to ship more than can
  leave whole; assert it when the length is computed at runtime, since a
  dropped message is indistinguishable from one that was never emitted.
- `diagnostics.undeliveredEvents: number` — `config.events` entries that never
  reached their port: scheduled outside the rendered quanta, a sysex sent to a
  port without a sysex handler, or evicted oldest-first because more arrived
  than the port's `capacity` before the processor drained them (the browser
  ring evicts the same way). `0` when every event arrived.
- `diagnostics.undeliveredMessages: number` — the same count for
  `config.messages` (outside the rendered quanta, or evicted from a full ring).
- `diagnostics.restoreError: { step: string; message: string; cause: unknown } | null`
  — when a `migrate` step throws on `config.restore`, the `error` that
  `node.restore()` returns with `{ ok: false }`; the render then starts from
  the processor's initial state, as the failed live restore leaves the node's
  state. `null` otherwise.

Repeat renders of the SAME processor value at the SAME `sampleRate` reuse the
compiled artifact automatically (the compile dominates wall time; instantiation
is fresh per render, so state never leaks between renders). Write one render per
test naturally — no manual memoization. A processor is treated as immutable once
rendered.

## Plain matchers — USE these (exact names + signatures)

Cite `packages/test/src/index.ts`. `result` = `RenderOfflineResult` (a hand-built
result-shaped object is also accepted — `diagnostics` is optional on the matcher
input side, exported as `RenderResultLike`). All throw on failure; `void` return
unless noted. They also throw, instead of passing, on an argument no assertion
can use: a NaN, infinite or negative tolerance, a NaN or infinite threshold or
expected sample position, or a NaN `expectedDb`.

Audio compare:

- `expectAudioMatches(actual, expected: RenderOfflineResult | Float32Array[], opts?: { tolerance?: number })` — default tolerance `0` (bit-exact). `Float32Array[]` form requires single-port actual; multi-port: pass full `RenderOfflineResult` (compares port set + sampleRate). ([cite: packages/test/src/index.ts :: `export function expectAudioMatches(`])
- `expectAudioMatchesGolden(actual, wavPath: string, opts?: { tolerance?: number })` — compares vs a WAV file; integer PCM8/16/24/32 is normalized to audio amplitudes (PCM8 is unsigned, centered at 128); float WAV values (format tag 3, or `WAVE_FORMAT_EXTENSIBLE` with an IEEE-float SubFormat, as `ffmpeg -c:a pcm_f32le` writes) are unchanged; compressed formats are rejected; sampleRate must match; single-port only. ([cite: packages/test/src/index.ts :: `export function expectAudioMatchesGolden(`])
- `await expectAudioMatchesSnapshot(actual: RenderOfflineResult | Float32Array | Float32Array[], opts?: SnapshotOptions): Promise<void>` — vitest-style auto WAV snapshot; first run writes, later runs compare within `opts.tolerance` (default `0` = bit-exact); `vitest -u` overwrites; `--ci` fails if missing. ([cite: packages/test/src/index.ts :: `export async function expectAudioMatchesSnapshot(`])
- `await expectAudioMatchesSnapshotWithState(actual, opts: SnapshotOptions, state): Promise<void>` — state-explicit worker, concurrent-safe (the chain form uses this). ([cite: packages/test/src/index.ts :: `export async function expectAudioMatchesSnapshotWithState(`])

Level / stability:

- `expectNoNaN(result)` — no NaN / ±Infinity. ([cite: packages/test/src/index.ts :: `export function expectNoNaN(`])
- `expectStable(result)` — the DSP stayed finite: no NaN / ±Infinity in the outputs, and `result.diagnostics.scrubbedSamples` is `0` when the result carries diagnostics (a runaway the render scrubbed to 0 fails). Level-agnostic: DC and clipping pass, so pair it with `expectPeakUnder` / `expectDcOffsetUnder`. ([cite: packages/test/src/index.ts :: `export function expectStable(`])
- `expectPeakUnder(result, dbfs: number)` — peak < dBFS. ([cite: packages/test/src/index.ts :: `export function expectPeakUnder(`])
- `expectRmsUnder(result, dbfs: number)` — RMS < dBFS. ([cite: packages/test/src/index.ts :: `export function expectRmsUnder(`])
- `expectMaster(result, opts?: { peakDbfs?: number; rmsDbfs?: number })` — defaults peak `-0.1`, rms `-14`; always also runs `expectStable`. ([cite: packages/test/src/index.ts :: `export function expectMaster(`])
- `expectSilence(result, opts?: { tolerance?: number })` — every sample 0 ± tol (default 0). ([cite: packages/test/src/index.ts :: `export function expectSilence(`])
- `expectDcOffsetUnder(result, threshold: number)` — |mean| per channel < threshold; `threshold` must be finite and > 0. ([cite: packages/test/src/index.ts :: `export function expectDcOffsetUnder(`])

Timing / spectrum (single-port; multichannel needs `channel`):

- `expectPeakAtSample(result, expectedAtSample: number, opts?: { tolerance?: number; port?: string })` — index of max|x|; multi-PORT needs `port`. ([cite: packages/test/src/index.ts :: `export function expectPeakAtSample(`])
- `expectLatency(result, expectedSamples: number, opts?: { tolerance?: number; channel?: number })` — impulse delay; single-port; multichannel needs `channel`. ([cite: packages/test/src/index.ts :: `export function expectLatency(`])
- `expectGainAtFreq(result, freqHz: number, expectedDb: number, tolerance: number, opts?: { channel?: number })` — the level at `freqHz` in dB relative to amplitude 1 (a full-scale sine reads 0 dB). A nonzero `freqHz` is a Hann-weighted least-squares sine fit at exactly that frequency, plus a constant: a pure tone reads its amplitude wherever it falls between FFT bins, a DC offset does not count, and the channel must hold at least one cycle of `freqHz` (fewer samples throw). `freqHz` 0 reads the absolute mean (DC). `expectedDb` `-Infinity` passes only for a level of exactly 0. `tolerance` is the POSITIONAL 4th arg; single-port; multichannel needs `channel`. ([cite: packages/test/src/index.ts :: `export function expectGainAtFreq(`])

Events / MIDI / state:

- `expectEventsEqual(result, expectedEvents: ExpectedEvent[])` — exact ordered name+payload+atSample. `ExpectedEvent = { name: string; payload: unknown; atSample: number }`. ([cite: packages/test/src/index.ts :: `export function expectEventsEqual(`], [cite: packages/test/src/index.ts :: `export type ExpectedEvent =`])
- `expectEventsContaining(result, partial: PartialExpectedEvent[])` — each partial exists (unordered, extras OK). `PartialExpectedEvent = { name: string; payload?: unknown; atSample?: number }`. ([cite: packages/test/src/index.ts :: `export function expectEventsContaining(`], [cite: packages/test/src/index.ts :: `export type PartialExpectedEvent =`])
- `expectEventCount(result, name: string, expectedCount: number)`. ([cite: packages/test/src/index.ts :: `export function expectEventCount(`])
- `expectStateMatches(result, expectedSnapshot: Uint8Array)` — byte-exact snapshot blob. ([cite: packages/test/src/index.ts :: `export function expectStateMatches(`])
- `expectMidiOut(result, portName: string, expectedMidiEvents: ExpectedMidiEvent[], opts?: { tolerance?: number })` — ordered MIDI on a `midiOutput` / `event.midi({to})` port. `ExpectedMidiEvent = MidiEvent & { atSample?: number }` (omit `atSample` = ignore timing). ([cite: packages/test/src/index.ts :: `export function expectMidiOut(`], [cite: packages/test/src/index.ts :: `export type ExpectedMidiEvent =`])
- `expectMidiBalance(result, portName: string, opts?: { hangingNotes?: number })` — noteOn/noteOff balance; a velocity-zero noteOn terminates a note just like noteOff; an unmatched termination always fails. `hangingNotes` is an integer upper bound (default `0`) on unclosed noteOns; there is no "unlimited" sentinel — `-1`, `Infinity`, `NaN` or a fraction throws. If you only want to observe the count without asserting a bound, skip this matcher and read `result.events.filter((e) => e.name === portName && e.payload.type === "noteOn").length` directly. ([cite: packages/test/src/index.ts :: `export function expectMidiBalance(`])

`SnapshotOptions = { snapshotPath?: string; snapshotName?: string; sampleRate?: number; tolerance?: number; port?: string }` ([cite: packages/test/src/index.ts :: `export type SnapshotOptions =`]). Precedence: `snapshotPath` > `snapshotName` > auto-infer from test name (`<test-file>__<test name>_<hash>__<n>.wav`; the test-name part is cut so the filename stays within 255 bytes, and the hash of the full name keeps cut names distinct). Chain-form automatic names count assertions within each test and reset for retries, repeats, and watch reruns. Concurrent tests should use the test context’s `expect`.

## Signal generators (return `Float32Array`)

[cite: packages/test/src/index.ts :: `export function sine(`] [cite: packages/test/src/index.ts :: `export function silence(`] [cite: packages/test/src/index.ts :: `export function impulse(`] [cite: packages/test/src/index.ts :: `export function sineSweep(`] [cite: packages/test/src/index.ts :: `export function whiteNoise(`] [cite: packages/test/src/index.ts :: `export function dc(`] [cite: packages/test/src/index.ts :: `export function ramp(`].

- `sine({ freqHz, durationSamples, sampleRate, amplitude?=1, phase?=0 })`
- `silence(durationSamples)`
- `impulse(durationSamples, opts?: { atSample?=0 })`
- `sineSweep({ startHz, endHz, durationSamples, sampleRate, type?: "lin"|"log" /*="log"*/, amplitude?=1 })`
- `whiteNoise({ durationSamples, amplitude?=1, seed?=1 })` — deterministic xorshift32
- `dc(durationSamples, value=1)`
- `ramp({ durationSamples, from, to })`

## MIDI builders — `midi` namespace

[cite: packages/test/src/index.ts :: `export const midi = {`]. Each returns a `MidiEvent`; `channel` defaults `0`.

- `midi.noteOn({ note, velocity, channel?=0 })`
- `midi.noteOff({ note, velocity?=0, channel?=0 })`
- `midi.cc({ controller, value, channel?=0 })`
- `midi.pitchBend({ value, channel?=0 })`
- `midi.programChange({ program, channel?=0 })`
- `midi.channelPressure({ pressure, channel?=0 })`
- `midi.aftertouch({ note, pressure, channel?=0 })`
- `midi.systemRealtime(status: number)`
- `midi.sysex(bytes: Uint8Array)`
- `midi.sequence(portName: string, entries: { at: number; event: MidiEvent }[]): OfflineEvent[]` — spreads straight into `config.events`.

## Sample / time helpers

[cite: packages/test/src/index.ts :: `export function samplesToMs(`] [cite: packages/test/src/index.ts :: `export function msToSamples(`] [cite: packages/test/src/index.ts :: `export function samplesToSec(`] [cite: packages/test/src/index.ts :: `export function secToSamples(`] [cite: packages/test/src/index.ts :: `export function bpmToSamples(`] [cite: packages/test/src/index.ts :: `export function bpmToMs(`].

- `samplesToMs(samples, sampleRate)` / `msToSamples(ms, sampleRate)`
- `samplesToSec(samples, sampleRate)` / `secToSamples(sec, sampleRate)`
- `bpmToSamples({ bpm, division, sampleRate })` / `bpmToMs({ bpm, division })`
- `Division = "1/1"|"1/2"|"1/4"|"1/8"|"1/16"|"1/32"`.

## Chain form (`@unworklet/test/extend`) — 19 matchers

[cite: packages/test/src/extend.ts :: `expect.extend({`] (registrations), [cite: packages/test/src/extend.ts :: `export interface UnworkletAudioMatchers<T> {`] (typed interface).
Names are NOT 1:1 with plain fn names. A method exists only when `expect(value)`'s value
is a `RenderOfflineResult` (otherwise its type is `never` = build error); `toMatchAudioSnapshot`
also accepts `Float32Array | Float32Array[]`.

- `toMatchAudio(expected, opts?)` = `expectAudioMatches`
- `toMatchAudioFile(wavPath, opts?)` = `expectAudioMatchesGolden`
- `await toMatchAudioSnapshot(opts?)` = `expectAudioMatchesSnapshot` (async)
- `toBeFinite()` = `expectNoNaN`
- `toHavePeakUnder(dbfs)` = `expectPeakUnder`
- `toHaveRmsUnder(dbfs)` = `expectRmsUnder`
- `toBeStable()` = `expectStable`
- `toBeMasterReady(opts?)` = `expectMaster`
- `toBeSilent(opts?)` = `expectSilence`
- `toHavePeakAtSample(expectedAtSample, opts?)` = `expectPeakAtSample`
- `toHaveGainAtFreq(freqHz, expectedDb, tolerance, opts?)` = `expectGainAtFreq`
- `toHaveLatency(expectedSamples, opts?)` = `expectLatency`
- `toHaveDcOffsetUnder(threshold)` = `expectDcOffsetUnder`
- `toMatchEvents(expectedEvents)` = `expectEventsEqual`
- `toHaveEventCount(name, expectedCount)` = `expectEventCount`
- `toContainEvents(partial)` = `expectEventsContaining`
- `toEmitMidi(portName, expectedMidiEvents, opts?)` = `expectMidiOut`
- `toHaveBalancedMidi(portName, opts?)` = `expectMidiBalance`
- `toMatchState(expectedSnapshot)` = `expectStateMatches`

```ts
// after `import "@unworklet/test/extend"`
expect(result).toBeStable();
expect(result).toHavePeakUnder(-6);
await expect(result).toMatchAudioSnapshot(); // async matcher
expect(result).toEmitMidi("out", [midi.noteOn({ note: 72, velocity: 100 })]);
```

## Complete real test — PRIMARY: `.uwk.ts` processor

The processor is authored in `.uwk.ts` (the recommended form; full authoring in
`dsl.md`). Two ways to get from a `.uwk.ts` on disk to a `CompiledProcessor` a
`renderOffline` call can consume:

- **Single-file source string → `lowerToProcessor`** (`@unworklet/lang/browser`
  or `@unworklet/lang`, [cite: packages/lang/src/browser.ts :: `export function lowerToProcessor(`]). Fast, no disk
  materialisation. **Only single-file**: throws if the `.uwk.ts` imports from a
  sibling (subgraph library module split into its own file — the pattern
  `dsl.md §4` recommends). Use for the common case where the whole processor
  lives in one file.
- **Multi-file entry path → `loadUwkProcessor`** (`@unworklet/lang`,
  `packages/lang/src/index.ts`). Materialises the entry `.uwk.ts` and every
  sibling `.uwk.ts` it imports as temp `.uwklowered.mjs` files next to their
  sources, dynamically imports the entry, and returns the `CompiledProcessor`.
  This is the offline / test counterpart to the Vite plugin's `?worklet`
  build-path import — reach for it when the processor splits into a subgraph
  library module.

  Sibling `.uwk.ts` imports are lowered to JavaScript for you. A plain TypeScript
  helper (`import { GAIN } from "./constants.ts"`) is left as you wrote it, so Node
  loads it by stripping its types, which needs a helper that is erasable —
  stripping removes annotations but cannot build an `enum`, a `namespace` or a
  parameter property, which Node transforms only behind
  `--experimental-transform-types`. That case reports an error naming the import.
  Give the helper a `.mjs` extension (or keep it erasable — a `const` object rather
  than an `enum`) to avoid it.

Single-file pattern from [cite: examples/demo/src/examples.render.test.ts :: `test("lowpass: a step input ramps smoothly toward it ($prev feedback works)"`]:

```ts
import { renderOffline } from "@unworklet/offline";
import { dc, expectStable, expectPeakUnder } from "@unworklet/test";
import { expect, test } from "vite-plus/test"; // stock vitest: from "vitest"
import { lowerToProcessor } from "@unworklet/lang/browser";

const SR = 48_000,
  FRAMES = 2048;

test("lowpass: a step input ramps smoothly toward it", async () => {
  const processor = lowerToProcessor(lowpassUwkSource); // single-file .uwk.ts source → CompiledProcessor
  const r = await renderOffline(processor, {
    sampleRate: SR,
    duration: FRAMES / SR,
    inputs: { main: [dc(FRAMES), dc(FRAMES)] }, // 2-ch step input
  });
  expectStable(r); // USE matchers: finite, nothing scrubbed (no runaway)
  expectPeakUnder(r, 0.1); // never overshoots the input
  expect(r.outputs.main![0]![FRAMES - 1]!).toBeGreaterThan(0.99); // converged
});
```

Multi-file pattern (processor + sibling subgraph):

```ts
import { fileURLToPath } from "node:url";

import { loadUwkProcessor } from "@unworklet/lang";
import { renderOffline } from "@unworklet/offline";
import { expect, test } from "vite-plus/test";

test("subgraph split across files renders correctly", async () => {
  // `./main.uwk.ts` imports `./gainStep.uwk.ts`. loadUwkProcessor handles
  // both — lower each, materialise temp siblings, dynamic-import the entry.
  // `fileURLToPath`, not `.pathname`: the latter yields `/C:/…` on Windows and
  // leaves `%20` in place, so the path never resolves.
  const processor = await loadUwkProcessor(
    fileURLToPath(new URL("./main.uwk.ts", import.meta.url)),
  );
  const r = await renderOffline(processor, {
    sampleRate: 48000,
    duration: 128 / 48000,
    inputs: { main: [new Float32Array(128).fill(0.1)] },
  });
  expect(r.outputs.main![0]![64]).toBeCloseTo(0.3);
});
```

A `.uwk.ts` source is bare top-level declarations + a bare `process(() => forSample(...))`
— no `defineProcessor` wrapper, no imports (`packages/unplugin/__fixtures__/stereo-gain.uwk.ts`; full rules in `dsl.md`):

```ts
// stereo-gain.uwk.ts   (// @ts-nocheck — the plugin lowers it at build)
const input = audioInput({ channels: 2, name: "main" });
const out = audioOutput({ channels: 2, name: "main" });
const gain = param.f32({ default: 1.0, min: 0.0, max: 4.0, automationRate: "a-rate" });
process(() => {
  forSample((i) => {
    out.left[i] = input.left[i] * gain[i];
    out.right[i] = input.right[i] * gain[i];
  });
});
```

A shipped consumer instead `import`s the `.uwk.ts` default export (compiled by
`@unworklet/unplugin` via `?worklet`; see `setup.md`) and passes the resulting
`CompiledProcessor` straight to `renderOffline`.

## Complete real test — SECONDARY: explicit core method API (`.processor.ts`)

Hand-write the processor with `defineProcessor` from `@unworklet/core` and pass it
directly to `renderOffline`. Use this only when you need a surface `.uwk.ts` does not
expose. End-to-end from [cite: packages/test/src/midi-integration.test.ts :: `test("expectMidiOut matches the re-emitted notes from a real render"`]:

```ts
import { defineProcessor, event, state } from "@unworklet/core";
import { renderOffline } from "@unworklet/offline";
import { expect, test } from "vite-plus/test";
import { expectMidiOut, expectMidiBalance, midi } from "@unworklet/test";

const noteThru = defineProcessor(() => {
  const inPort = event.midi({ from: "main", name: "in" });
  const outPort = event.midi({ to: "main", name: "out" });
  // ... re-emit each inbound note up an octave ...
  return {
    process: () => {
      /* ... */
    },
  };
});

test("expectMidiOut matches the re-emitted notes from a real render", async () => {
  const result = await renderOffline(noteThru, {
    sampleRate: 48000,
    duration: 256 / 48000,
    events: midi.sequence("in", [
      { at: 0, event: midi.noteOn({ note: 60, velocity: 100 }) },
      { at: 128, event: midi.noteOff({ note: 60 }) },
    ]),
  });
  expectMidiOut(result, "out", [
    { type: "noteOn", channel: 0, note: 72, velocity: 100, atSample: 0 }, // block-local atSample
    { type: "noteOff", channel: 0, note: 72, velocity: 0, atSample: 0 },
  ]);
  expectMidiBalance(result, "out");
});
```

## Rules of thumb (verified)

- USE the matchers; never hand-roll audio assertions (no manual sample loops for RMS / peak / NaN / latency / FFT). Drop to inline `expect(...).toBeCloseTo(...)` only for a one-off positive check the matcher set has no equivalent for (e.g. "reaches a level").
- `renderOffline` is ASYNC — always `await`. ([cite: packages/offline/src/index.ts :: `export async function renderOffline<`])
- Emitted `result.events[].atSample` is block-local (0..127); config inbound `events[].atSample` is absolute. ([cite: packages/offline/src/index.ts :: `export type OfflineEvent =`] [cite: packages/offline/src/index.ts :: `emittedEvents.push({ name: port.name, payload, atSample: slotAtSample });`])
- `expectGainAtFreq` `tolerance` is the positional 4th arg, not in `opts`. ([cite: packages/test/src/index.ts :: `export function expectGainAtFreq(`])
- Multichannel ports: `expectGainAtFreq` / `expectLatency` require `{ channel }`; multi-PORT results require `{ port }` (`expectPeakAtSample`) or the full-result form — else they throw.
- Plain matchers need no setup; the chain form needs the one-time `import "@unworklet/test/extend"`.
- Renders are deterministic: default `expectAudioMatches` tolerance is `0` (bit-exact), snapshots compare bit-exact across runs, and `whiteNoise` is seeded — so re-running the same config reproduces the same outputs + `state`.

## Vite worklet debug self-checks

With `@unworklet/unplugin`, Vite serve mode enables the existing per-quantum ring-header
checks inside the AudioWorklet runtime itself. They check positive capacity, bounded
unsigned head-minus-tail fill, and nonnegative overflow for event, message and MIDI
rings. A violation is posted to the main thread and logged as an audio-thread
self-check violation. This diagnoses those header invariants; it does not prove
all DSP values finite, every memory access safe, or real-time deadlines met.

The dev replacement is confined to the core runtime's free self-check identifier;
it does not set an AudioWorklet realm global. Dependency prebundling receives the
same flag through the optimizer’s compiler define, so it does not rely on the
page realm either. Other defines and string-embedded Blob source are unchanged.
The Vite production build sets the
gate false. The browser regression verifies an actual emitted worklet bundle with
the checker removed and no diagnostic for the same injected malformed header,
including when a realm global is true. These guarantees concern the Vite plugin
pipeline. A standalone packed core runtime or `@unworklet/lang/browser` Blob is
not covered by that production-removal guarantee. A node that `createNode`
compiles for another sample rate or render quantum also runs from a Blob, with
the inline runtime of `@unworklet/core/worklet-runtime`; the dev replacement does
not reach it, so its checks stay off, in dev as in production. The packed-consumer
matrix covers dev and production on Vite 7.3.5 and 8.0.16.

Sources: `packages/unplugin/src/selfcheck-define.ts`,
`packages/unplugin/src/selfcheck.browser.test.ts`,
[cite: packages/core/src/selfcheck.ts :: `export function checkRingHeader(`],
[cite: packages/core/src/worklet.ts :: `audit(state.eventRingsWasmHeaderViews, state.eventRings, "event");`].

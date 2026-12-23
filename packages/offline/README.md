# @unworklet/offline

Render an unworklet processor to PCM with no browser — pure JS over
`WebAssembly.instantiate`, in Node / Bun / Deno. Feed it audio, param
automation, MIDI, and main→worklet events; get back the output samples, the
events the processor emitted, and the end-of-render snapshot blob. Ideal for
tests, golden-file regressions, and offline bounce.

```bash
npm install @unworklet/offline @unworklet/core
```

## Usage

```ts
import { writeFileSync } from "node:fs";

import { renderOffline, encodeWav } from "@unworklet/offline";
import { myProcessor } from "./processor.ts"; // a defineProcessor(...) export

const result = await renderOffline(myProcessor, {
  sampleRate: 48000,
  duration: 2.0, // seconds (rounded up to a whole render quantum, 128 samples by default)
  inputs: { main: [leftChannel, rightChannel] }, // per audioInput({ name }) port
  params: { gain: [0.5, 0.5, 0.8] }, // per param.named() slot (automation curve)
});

result.outputs.main; // Float32Array[] per channel
result.events; // worklet → main events (event({to:'main'}) + outbound MIDI), with atSample
result.state; // snapshot blob captured at the end of the render
result.diagnostics.scrubbedSamples; // output samples replaced with 0 because the DSP produced NaN/±Inf (0 = healthy)
result.diagnostics.droppedSysexMessages; // outbound sysex refused because its length would not fit whole (0 = healthy)
result.diagnostics.undeliveredEvents; // config.events that never reached their port (0 = healthy)
result.diagnostics.undeliveredMessages; // config.messages that never reached the processor (0 = healthy)
result.diagnostics.restoreError; // why config.restore failed to migrate, or null; the render then starts from the initial state

// Repeat renders of the same processor at the same sampleRate reuse the compiled
// artifact (instantiation stays fresh per render, so state never leaks) — write
// one render per test without manual memoization.

writeFileSync("out.wav", encodeWav(result.outputs.main, result.sampleRate)); // Bun/Deno: use their own write API
```

In a Node + TypeScript project, install Node's types and let `tsc` import the
`.ts` processor source directly:

```bash
npm install -D @types/node
```

```jsonc
// tsconfig.json
{
  "compilerOptions": {
    "module": "nodenext",
    "types": ["node"],
    "allowImportingTsExtensions": true,
    "noEmit": true,
  },
}
```

The packages are ESM-only, so your `package.json` needs `"type": "module"`. Run it
with `node`, which strips types natively, or any TS runner such as `tsx`.

## Rendering a `.uwk.ts` processor

`renderOffline` takes a `CompiledProcessor`. A `.processor.ts` exports one
directly; `.uwk.ts` sugar is lowered to one first with `@unworklet/lang` — no
Vite plugin, no browser:

```bash
npm install -D @unworklet/lang
```

```ts
import { readFileSync } from "node:fs";

import { lowerToProcessor } from "@unworklet/lang";
import { renderOffline } from "@unworklet/offline";

const proc = lowerToProcessor(readFileSync("./sine.uwk.ts", "utf8"));
const result = await renderOffline(proc, { sampleRate: 48000, duration: 1 });
```

`lowerToProcessor` resolves `@unworklet/core`'s types from disk, so it runs from
any working directory once both packages are installed.

## `RenderOfflineConfig`

| field                | meaning                                                                           |
| -------------------- | --------------------------------------------------------------------------------- |
| `sampleRate`         | render sample rate; finite and > 0                                                |
| `duration`           | seconds, finite and ≥ 0; rounded up to a whole number of render quanta            |
| `renderQuantumSize?` | samples per `process()` call (default 128), as a `renderSizeHint` context renders |
| `inputs?`            | `{ [audioInputName]: Float32Array[] }` per-channel input                          |
| `params?`            | `{ [paramName]: number[] }` automation (1 value = constant)                       |
| `messages?`          | `[{ name, payload, atQuantum? }]` — main→worklet `event({from:'main'})`           |
| `events?`            | `[{ name, payload, atSample }]` — inbound MIDI (`event.midi({from:'main'})`)      |
| `profile?`           | snapshot profile to capture (default: union of all persistent)                    |
| `restore?`           | initial state blob (migrated to the current schema before rendering)              |

As in the browser, an input with fewer channels than its port repeats channel 0 in
the others, param values are clamped to the declared `[min, max]`, and a `k-rate`
param takes one value per quantum: the one at its first sample. `events` reach the
processor in `atSample` order, entries at the same sample in array order.

A `messages` or `events` entry whose `name` matches no declaration throws, and so
does a fractional `atQuantum` (an integer quantum index, default 0). An entry
scheduled outside the rendered quanta, or evicted because more arrived in one
quantum than the declaration's `capacity`, is counted in
`result.diagnostics.undeliveredMessages` / `undeliveredEvents`.

## Also exported

- `encodeWav(channels, sampleRate, opts?)` / `decodeWav(bytes)` — 8/16/24/32-bit
  integer and 32f/64 float PCM WAV (`opts.bitDepth`, default `"32f"`). An integer
  depth stores `sample × 2^(bits − 1)`, rounded and clamped (8-bit is unsigned
  around 128); `decodeWav` returns integer PCM as those stored integers and float
  PCM (including `WAVE_FORMAT_EXTENSIBLE` IEEE float) as its values.

## Related packages

- `@unworklet/core` — define the processor you render here (`defineProcessor`, the DSL primitives).
- `@unworklet/test` — Vitest matchers built on top of `renderOffline`.
- `@unworklet/lang` — write processors in `.uwk.ts` sugar.
- `@unworklet/unplugin` — load processors in the browser via `?worklet`, plus DevTools.

License: MIT.

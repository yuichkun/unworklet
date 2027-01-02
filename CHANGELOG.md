# Changelog

The five published packages — `@unworklet/core`, `@unworklet/lang`,
`@unworklet/offline`, `@unworklet/test`, `@unworklet/unplugin` — are versioned in
lockstep, so one entry covers all of them.

This project is pre-1.0: the minor is the breaking-change axis, matching npm's
`^0.1.0` range semantics (`^0.1.0` accepts `0.1.x` and refuses `0.2.0`).

## 0.7.0 — 2027-01-01

Graph capture catches invalid handlers and buffer declarations earlier.
Offline rendering follows the browser more closely, which can change the
output of existing renders. When upgrading from 0.6.x, update all installed
`@unworklet/*` packages together to 0.7.0 and review the migrations below.

### Breaking

- **`onReceive` / MIDI `onEvent` registered inside `forSample`, `forIndex`,
  `everyNSamples`, or another handler throws at graph capture** (stable ID
  `scope-violation`). Such a handler drained its port on its own, so the other
  handlers on that port never saw the messages it took. Register handlers at
  the top level of `process`, or in a method it calls.

- **A handler that uses a state / buffer value read outside its own body fails
  the build** (stable ID `handler-outer-read`). Handlers run before the rest of
  `process`, so `const v = s.read(); port.onReceive(() => s.write(v.add(1)))`
  saw 0 instead of the value. Call `.read()` inside the handler body.

- **Graph capture rejects a value of the wrong type at a write, index or
  offset.** A state or buffer write takes the slot's type, an audio output
  sample and a `readInterpolated` position take `f32`, a buffer index, a sample
  offset and an emit's `atSample`, `length` and MIDI fields take `i32`, an emit
  `cond` takes `bool`, and `storeVec` takes `f32x4`. A value of another type built
  a module that WebAssembly rejected at render ("expected type i32, found
  f32"); the error now names the position and both types (stable ID
  `value-type-mismatch`). Convert the value as the error says, such as
  `i32(x)` or `f32(x)`. `bool` and `i32` still pass for each other.

- **A buffer declaration rejects a size below 1, `NaN`, `Infinity`, or a
  missing options object** (stable ID `illegal-buffer-size`). Such a size let
  writes land in the next buffer, moved the next buffer back over the previous
  one, or made the render trap with "memory access out of bounds". `state.buffer.f32(100)` declared a
  buffer of size `undefined`; write `state.buffer.f32({ size: 100 })`. A
  fractional size of at least 1 still holds `floor(size)` elements.

- **Graph capture rejects param declarations the browser refuses.** A param
  without a name or with an empty name (stable ID `param-missing-name`), two
  params with one name (`duplicate-param-name`), and a `default` outside
  `[min, max]`, a non-finite `default`, a `NaN` bound or `min > max`
  (`illegal-param-range`) used to build and render offline, then made
  `createNode` fail with an unrelated "node name is not defined" error. Name
  every param once with `.named("x")`, and keep `default` inside the range. A
  subgraph that declares a param now fails on its second `instantiate`,
  because the param does not take the instance name; declare the param in the
  processor and pass it to the subgraph instead. An infinite `min` / `max`
  still builds: it becomes ±3.4028235e38, the widest AudioParam range, where
  the worklet module used to write it as `0`.

- **Graph capture rejects two audio ports of one direction with one name**
  (stable ID `duplicate-audio-port-name`). Both ports shared one I/O region, so
  one port's audio was lost. Give each `audioInput` and each `audioOutput` its
  own name; an input and an output may still share one.

- **`.ch(c)` rejects a channel outside the port's declared channels** (stable
  ID `audio-channel-out-of-range`). Such a channel read or wrote the next
  port's audio, or trapped with "memory access out of bounds". Loop up to the
  port's `channels`, or declare the port with the channels you use.

- **A per-profile `snapshot` that is `"persistent"` in any profile requires a
  user-defined name**, like `snapshot: "persistent"` already did. An unnamed
  `state` or buffer with `.expose({ snapshot: { live: "persistent" } })` used to
  build, then was silently left out of every snapshot. Name the slot with
  `.named("x")` or `.expose({ name: "x", snapshot: { … } })`.

- **`renderOffline` rejects schedule entries it cannot deliver.** A message or
  event whose name matches no declaration, a non-integer `atQuantum`, and a
  sysex event longer than its port's limit throw before the first quantum,
  wherever they are scheduled. An event for an unknown port and a fractional
  `atQuantum` used to be dropped without a word, and a misspelled message or an
  oversized sysex threw only when its quantum was rendered. Correct the name,
  give `atQuantum` the intended integer quantum, or split the sysex transfer.

- **`renderOffline` hands inputs, params and MIDI to the processor as the
  browser runtime does**, so renders that hit these cases change: an input
  given fewer channels than its port declares repeats channel 0 into the rest
  instead of leaving them silent, param values are clamped to the declared
  range, a k-rate param holds its value at each quantum's first sample, and
  `config.events` arrive in `atSample` order (events at one sample keep their
  array order) instead of array order. Listen to and regenerate goldens
  rendered from such configs.

- **`@unworklet/test` matchers reject arguments that made them pass any
  audio.** A `NaN`, infinite or negative tolerance, a `NaN` or infinite
  threshold or expected sample position, a DC threshold that is not above 0, a
  `hangingNotes` that is not a non-negative integer, and a `NaN` `expectedDb`
  throw. A fractional or `NaN` channel index throws as out of range. Pass
  finite values in range.

- **`expectGainAtFreq` reads the level of the tone at exactly the requested
  frequency.** It read the nearest FFT bins, so a tone between bins read low
  (3.9 dB low at 1001.95 Hz over 4096 samples), and a DC offset counted as a
  low tone (a 0.5 offset passed as -6 dB at 10 Hz). An expected level or a
  tolerance chosen to match 0.6.0's reading may need updating. A nonzero
  frequency needs at least one full cycle in the channel; 0 Hz still reads the
  absolute mean.

- **The dev server evaluates a `?worklet` processor only for an import written
  in your code.** Any `?worklet` URL sent to the dev server used to run the file
  it named, inside or outside the project, so another page or host that could
  reach the server could run code or read files. An `import()` that Vite cannot
  analyze (`/* @vite-ignore */`, a path held in a variable) reaches the server as
  such a URL and no longer loads in dev. Write the path as a string literal or a
  relative template (``import(`./voices/${name}.processor.ts?worklet`)``).

### Added

- `renderOffline` result `diagnostics` reports `undeliveredEvents`,
  `undeliveredMessages` and `restoreError`. The counters cover config entries
  that never reached the processor: scheduled outside the rendered quanta,
  evicted from a full ring (oldest first, as the browser ring evicts), or, for
  events, sysex sent to a port with no sysex handler. `restoreError` carries
  the error of a `config.restore` whose migration failed; the render starts from
  the initial state, as a failed live `restore()` leaves the node. A test that
  compares `diagnostics` with deep equality needs the three fields.

### Fixed

- A value used several times in one expression is emitted once. Nested reuse
  such as repeated `e = e.mul(e)` emitted its innermost value 2^depth times (16
  levels gave 1.2 MB of WebAssembly, now 320 bytes) and spent about a minute in
  analysis at 24 levels. Rendered sound is unchanged, an expression without a
  repeated operand emits the same bytes, and a diagnostic for a reused node is
  reported once instead of once per path.

- `encodeWav` stores the integer bit depths (8, 16, 24 and 32) at full scale.
  It stored a 0.5 sample as 1 LSB, so those files were nearly silent (about
  -90 dB at 16 bit); re-encode integer-depth files written with 0.6.0. 8-bit is
  stored unsigned around 128, and `NaN` as silence.

- A long `renderOffline` schedule no longer costs quanta × entries: each
  message and event is placed once instead of every quantum rescanning the
  lists.

- `.uwk.ts` lowers unary `+` on a DSP value as the value itself. It ran
  JavaScript's `+` on the node, gave `NaN`, and rendered silence without an
  error.

- `.uwk.ts` gives the `$prev` slot the type of a method's return expression
  when the return uses operators. Such a return used to type the slot from the
  first `Node<T>` parameter, or `f32`, so an `i32` counter, an `f32` average of
  an `i32` input, or a `bool` result failed to build or wrote into a slot of
  the wrong type.

### Docs

- The guide gives a pitch bend handler's value as 0..16383 with the wheel at
  rest at 8192, the range `node.midi.<name>.send` and an outbound `emitIf`
  take; it said 14-bit signed. It also states that a noteOn with velocity 0
  reaches noteOn handlers, not noteOff handlers.

## 0.6.0 — 2026-11-12

`?worklet` processors play on an `AudioContext` at any sample rate and render
quantum, and `forIndex` keeps fixed-length loops independent of the quantum.
This release includes compatibility changes: `SAMPLES_PER_BLOCK` is removed,
Node 20 and Vite 6 are no longer supported, and several forms that type-checked
or declared without error but could not work are now rejected. Review the
migrations below when upgrading from 0.5.x, and update all installed
`@unworklet/*` packages together to 0.6.0.

### Breaking

- **`SAMPLES_PER_BLOCK` is removed from `@unworklet/core` and the `.uwk.ts`
  ambient names.** The samples per `process()` call are now part of the compile
  target: `compile(processor, { renderQuantumSize })` (default 128) builds the
  WASM for one render quantum, matching an `AudioContext` created with a
  `renderSizeHint`. Migrate each use:
  - A loop that must run a fixed number of times per call (FFT bins, a table,
    voices) — often written as `forSample` because it ran 128 times — becomes
    `forIndex(count, (index) => …)`, which keeps its length at every quantum.
    `forSample` runs `ctx.renderQuantumSize` iterations.
  - Arithmetic on the quantum inside a processor body uses
    `ctx.renderQuantumSize` (ambient `ctx` in `.uwk.ts`).
  - Host code that sized blocks for `compile(...).driver` or `renderOffline`
    reads `renderQuantumSize` from the compile or render result, or uses `128`
    for the default target.

- **Unary numeric functions fix number-only results to `Node<"f32">`.**
  `neg`, `abs`, `sin`, `cos`, `tan`, `tanh`, `exp`, `log`, `sqrt`, `floor`,
  `ceil`, and `frac` reject contextual assignments or explicit generic claims
  that contradict the emitted scalar type. Use a typed operand, such as
  `abs(i32(-7))` or `sin(f64(0.5))`, rather than a result annotation or generic
  argument to select integer or double-precision math. `Node<T> | number`
  inputs return `Node<T> | Node<"f32">`; normalize the operand explicitly when
  a single result type is required. Runtime behavior is unchanged.

- **The `.expose(options)` preservation bug fix restores core validation for
  non-literal options.** For example, variable options with
  `publish: { rateFps: 0 }`, buffer `publish`, or whole `null` / `undefined`
  arguments fail instead of being silently discarded. Use a positive finite
  scalar publish rate, remove buffer publishing (use `node.snapshot()` or publish
  scalar slots), and pass a valid options object. Valid nameless options keep
  their inferred binding name.

- **`NodeErrorEvent` no longer includes `{ code: "queue-overflow" }`.** The
  runtime never delivered it to `onError`. Remove any `queue-overflow` case and
  read `node.events.<name>.diagnostics.overflowCount()` or
  `node.midi.<name>.diagnostics.overflowCount()` to detect dropped events.

- **MIDI port names are unique within a processor, across inputs and
  outputs.** Same-name ports shared one ring and one `node.midi.<name>` entry,
  so `send()` on the input did nothing. A duplicate name now fails the build;
  rename one of the ports.

- **`instantiate` no longer accepts a bare number or boolean for a `Node`
  argument.** `instantiate(sg, 0.5)` type-checked, but the subgraph body
  received the raw number, so a method-form call such as `coef.add(x)` threw
  at build time. Construct the argument: `instantiate(sg, f32(0.5))` or
  `instantiate(sg, bool(true))`. Plain-number arguments such as
  `(sr: number) => …` are unchanged.

- **Node 20 and Vite 6 are no longer supported.** Every package requires Node
  `^22.18.0 || >=23.6.0`, the first releases that strip TypeScript types by
  default, and `@unworklet/unplugin` requires Vite 7 or 8. Upgrade Node and Vite
  before upgrading unworklet.

### Added

- **`?worklet` processors run on any `AudioContext`.** The build still compiles
  each processor for 48000 Hz and 128-sample render quanta. When the context's
  sample rate or `renderQuantumSize` differs, `createNode` compiles the
  processor for the context in a page Web Worker and loads the result from a
  Blob URL; the node plays what a build for that target would, and snapshots and
  restores against the compiled declarations' schema hash. `@unworklet/unplugin`
  emits a compile worker per processor (`<name>.compile-worker-<hash>.js`); the
  compiler is one chunk they share (about 12.6 MB, 2.7 MB gzipped), fetched only
  by a worker. A page with a Content-Security-Policy must allow `blob:` scripts
  and same-origin workers, and a cross-origin-isolated page must serve the worker
  with its COEP header. In dev the plugin adds the worker's core entries and
  core's binaryen to `optimizeDeps.include` (and lets Vite 7's optimizer
  accept top-level await), so starting a worker does not reload the page. New surface:
  `WorkletNamespace.compileWorkerUrl`, `@unworklet/core/compile-worker`
  (`serveCompileRequests`), and `@unworklet/core/worklet-runtime` (the inline
  worklet runtime as a string).
- **`compileSource(source, { sampleRate, renderQuantumSize })`** compiles a
  `.uwk.ts` source in the browser for a target; pass the context's values.
  Browser-compiled processors have no compile worker, so `createNode` still
  rejects a context that differs.
- **Render quanta other than 128.** `ProcessorContext.renderQuantumSize`,
  `CompileOptions.renderQuantumSize`, and `CompileResult.renderQuantumSize`
  select and report the compile target's samples per call. `forSample` loops,
  audio and parameter I/O, sample-offset checks, and the publish cadence follow
  it; `forSample.byN` accepts the powers of two that divide it, and the
  `illegal-stride` error lists them. `renderOffline` takes
  `renderQuantumSize` and reports it on the result. Namespaces built from
  compile metadata carry `bakedRenderQuantumSize`, and `createNode` compiles
  for (or, without a compile worker, rejects) a context whose
  `renderQuantumSize` differs, instead of the worklet silencing the node at
  run time.
- **`forIndex(count, (index) => …)`** runs a loop exactly `count` times per
  call, whatever the render quantum. `count` is a compile-time integer from 1 to
  2^31 − 1 (`illegal-forindex-count`); emits inside it keep the enclosing
  `forSample`'s sample as their default `atSample`.

### Fixed

- A published state whose `rateFps` asks for more than one update per render
  quantum publishes on every call indefinitely. Its sample counter no longer
  grows on each call until it overflows after long continuous rendering and
  publishing stops.

- `.uwk.ts` preserves variable and helper-call `.expose(options)` names,
  snapshot policies, and scalar publishing. Nameless options retain the binding
  name; option expressions run once and core reads their getters lazily.
  Custom `expose` methods retain their original options and generated types.

- `everyNSamples` preserves its cadence across long-running renders and accepts
  large positive integer periods without 32-bit truncation or audio-thread traps.
  Existing stride, nesting, and snapshot behavior is preserved; no migration is
  required for public snapshots.

- Events and MIDI emitted in the last rendered quantum reach subscribers after the
  context suspends, closes or is interrupted, and after an offline render ends.

- A `createNode()` whose ready handshake fails or times out shuts its worklet
  down: the processor renders silence and stops, including after a WebAssembly
  initialization failure. The handshake error remains the rejection reason.

- Live `restore()` commits persistent state only after the restored AudioParam
  values reach the rendering thread, so restored state no longer runs under the
  previous parameter values.

- Outbound events and MIDI without `atSample` are timestamped with the innermost
  sample index in nested loops, and with block start in message and MIDI handlers.

- Floating-point remainder (`%`) returns the exact result for finite inputs.

- DSP-conditional buffer writes accept computed indices, such as
  `if (i < 127) buf[i + 1] = 0.5`.

- `.uwk.ts` runtime compilation keeps core import aliases and namespace imports
  working instead of failing with `ReferenceError`.

- Authored names such as `mul` or `select` no longer collide with the helpers
  generated for operator sugar.

- Helper results returned from `if`/`else` branches, and DSP values stored in
  local array or object literals, keep DSP arithmetic instead of rendering
  silence.

- `options()` and `migrations()` references are distinguished from object keys
  and property names that share a processor-body declaration's name.

- Vite dev servers enable the ring self-checks inside the AudioWorklet realm,
  including for prebundled dependencies.

- DevTools keeps telemetry and MIDI injection separate for each app page on the
  same dev server, keeps a note held by one input when another input releases
  it, and labels Signals measurements as a mono downmix.

## 0.5.0 — 2026-10-06

Safer processor compilation and testing, more reliable runtime and hot-reload
behavior, and an assisted playground editor. This release includes compatibility
changes; review the migrations below when upgrading from 0.4.x. Update all
installed `@unworklet/*` packages together to 0.5.0.

### Breaking

- **Browser-compiled processors enforce their baked sample rate.** Browser
  `compileSource` preserves the compiler's `bakedSampleRate` metadata, so
  `createNode` rejects contexts whose rate differs from the compiled 48000 Hz
  before loading the worklet module. Live-coding consumers must request
  `new AudioContext({ sampleRate: 48000 })` instead of relying on the device's
  default rate; browser compilation has no sample-rate option.
- **Message and MIDI handlers enforce loop bounds at compilation.** Handler
  `forSample.byN` strides must be one of `1, 2, 4, 8, 16, 32, 64, 128`, and
  `everyNSamples` divisors must be positive integers. Invalid handler loops fail
  with `illegal-stride` or `illegal-everyn-divisor` instead of reaching the audio
  thread. Replace invalid strides with an allowed value and zero, negative,
  fractional, or non-finite divisors with a positive integer. Valid handlers need
  no migration.
- **MIDI balance follows velocity-zero Note On termination semantics.**
  `expectMidiBalance` / `toHaveBalancedMidi` treat `noteOn` with velocity `0`
  as a note termination. A zero-velocity Note On followed by Note Off contains
  two terminations and fails, including when `hangingNotes` permits open notes.
  Update fixtures to use a positive-velocity Note On to start a note, and emit
  exactly one termination per outstanding note.
- **Golden audio comparisons normalize integer PCM.** PCM8/16/24/32 references
  are compared with normalized audio samples; callers supplying raw integer
  amplitudes must normalize their actual samples. Compressed WAV references
  must be converted to integer PCM or floating-point WAV.
- **DC gain uses the undoubled FFT amplitude.** A constant amplitude of `1`
  measures `0 dB`, and amplitude `0.5` measures approximately `-6.02 dB`.
  Remove any `+6.02 dB` compensation from DC expectations.
- **Snapshot restore requires matching state and buffer element types.** Worklet
  and offline restore skip a saved slot when its type differs from the destination,
  even if the byte length matches. For example, an `f32` state is not reinterpreted
  as `i32`, and an `f32` buffer is not copied into an equally sized `f64` buffer.
  The destination slot is left unchanged; live restore reports the name in
  `skipped`. When changing a declaration's type, add a migration from the old
  schema hash to the new one that decodes the old type, converts its values, and
  writes the slot
  with the destination type. For scalar `f32` to `i32`, use
  `helpers.parseSlot(blob, "value", "f32")`, choose the required rounding, and call
  `helpers.writeSlot("value", "i32", convertedValue)`. Unchanged slot types require
  no migration.
- **Automatic chain audio snapshots use one reference per assertion.** Filenames
  are distinct within a test, and numbering restarts for retries, repeats and
  reruns, including cached setup dependencies with `isolate: false`. Tests with
  multiple unnamed assertions need a separate reference for each assertion;
  review those references rather than overwriting a shared golden.

### Fixed

- Vite configuration waits for initial worklet type generation while keeping
  generated configuration files available synchronously. Dev startup discovers
  worklet imports before a browser request; processor/helper edits and added or
  removed imports refresh declarations and remove stale witnesses.
- Repeated native processor builds reload local ESM helper graphs while
  preserving external package identity and native CommonJS behavior.
- `$prev` feedback derives its scalar from the resolved return type regardless of
  quote style, whitespace, parentheses, type aliases, or intersections.
- Generated `$prev` feedback slots and return temporaries avoid collisions with
  authored identifiers.
- Published Volar declarations remain compatible with the supported TypeScript
  versions, including 5.0.4, 5.5.4 and 5.9.3, without increasing the minimum.
- Offline event and MIDI drains preserve order and terminate when signed
  32-bit ring counters wrap.
- Offline rendering preserves exact 128-sample quantum durations despite
  floating-point roundoff. A duration above the exact boundary still rounds up.
- Processors without declared audio ports can be created for MIDI and control
  processing. Their native node has one silent output; public port maps stay empty.
- Disposing a node stops its DSP after the queued shutdown reaches the worklet,
  including after a processing failure, and releases its active processor lifetime.
- SIMD buffer loads preserve their read-time lanes across later writes and support
  method-form vector arithmetic with numbers or other loaded vectors (#73, #74).
- The lang CLI and helper-free sugar compilation resolve package-relative paths
  on Node 20.0.0, preserving the declared Node >=20 support.
- Parameter snapshots and devtools captures preserve current `AudioParam.value`
  settings while the context is suspended, including before the first render.
- Worklet revision URLs and processor registrations include their metadata, so
  parameter renames with unchanged WASM can coexist in the same AudioContext.
- Vite HMR refreshes the raw processor namespace along with its compiled wrapper,
  keeping parameters, migrations, and DSP revisions consistent.
- DevTools releases held MIDI keys on their original port and channel when
  routing changes or the view closes. Panic also sends All Notes Off on every
  channel of the selected input.
- DevTools graph and live-state views unsubscribe on unmount and ignore
  connections that finish after the view closes. Signed buffers render around a
  zero baseline; `i64` lists preserve exact integer values, while their charts
  are explicitly approximate.

### Playground editor

- Sugar-aware completion, inferred-type hover, signature help, and static diagnostics
  run in a browser worker using the same ambient types and Volar mappings as the
  language tools. Editor results are scoped to a model and source version.
- API reference and sugar help provide searchable, source-typed signatures and
  executable examples without replacing the editor's contents.
- Compile/runtime failures retain structured codes and messages. `LowerError`
  optionally supplies original-source UTF-16 `sourceRange` offsets; unsupported
  DSP `if` errors identify their condition. Unpositioned failures remain
  document-level diagnostics.
- Expanding the editor preserves its model, undo history, cursor, diagnostics,
  worker and running audio session. Closing it restores focus and page position.

### Demo playback

- Play and Stop gate effect output, including processors that generate audio
  without a main input. Stopped effects stay silent through recompilation and
  crossfades; MIDI instruments remain playable directly from their keys.
- Cancelled playback and obsolete compile results cannot restart a stopped or
  destroyed demo. Recompiling a playing generator into an input effect starts
  its selected input source.

## 0.4.1 — 2026-10-04

Audio snapshot comparisons honor the configured tolerance, and the demo identifies
its actual workspace build. Public APIs and DSP/runtime behavior remain compatible
with 0.4.0; no migration is required.

### Fixed

- **Audio snapshot tolerance.** `expectAudioMatchesSnapshot` and
  `expectAudioMatchesSnapshotWithState` compare decoded WAV samples when
  `tolerance > 0`. Omitted or zero tolerance retains byte-exact comparison.
  Sample-rate, channel-count and frame-count mismatches, non-finite samples, and
  differences beyond the tolerance still fail.

### Verification and release

- One-second WAV goldens cover the public DSP operations and every demo example.
  Golden-update tests verify that unchanged sources preserve the corpus, including
  pipe-composition comparisons against the existing sine golden.
- The release workflow requires a verified 1800-second soak on both transports,
  run concurrently against the exact release checkout, before tagging or
  publication. Relevant runtime pull requests receive a short soak; changes to
  the release gate receive a full soak. Full checkout history supports the
  production branch's fast-forward push.
- The demo footer and `build-info.json` identify the verified workspace package
  version, actual checkout revision and freshly rebuilt package artifacts.
  Previews and dirty builds are explicit, and development mode reports version
  unavailable. Inconsistent versions, stale inputs or unexpected package
  resolution fail the production demo build.

## 0.4.0 — 2026-10-03

The exponent operator works on DSP values. In 0.3.x, `x ** y` in a `.uwk.ts`
file compiled without an error and played silence; it computes a power through
a new `pow` primitive. This release includes one compatibility change; check it
below when upgrading from 0.3.x.

### Breaking

**The exponent operator on an integer value fails the build.** An `i32` or
`i64` operand of `**`, such as a MIDI field or a `state.i32`, stops the build
with `pow() needs f32 or f64 operands`. Without a type check, 0.3.x built it and
the expression evaluated to `NaN`; the editor and `unworklet-tsc` already
reported it as a type error. Convert the integer to `f32` first.

For example, a MIDI note converted to a frequency:

```ts
// Before: note is a Node<"i32">, so the exponent is an integer.
hz.write(440 * 2 ** ((note - 69) / 12));
```

converts the note before dividing:

```ts
hz.write(440 * 2 ** (f32(note - 69) / 12));
```

### Added

- **`pow(base, exponent)` and the exponent operator in `.uwk.ts`.** `a ** b`
  lowers to `pow(a, b)` whenever an operand is a DSP value, in the build, the
  in-browser compile and the editor; `number ** number` stays a build-time
  constant. `pow` is also a `Node` method (`x.pow(y)`). Results follow
  JavaScript's `**`, special values included: a negative base with a fractional
  exponent is `NaN`, and `x ** 0` is 1. An integral exponent up to ±127 is
  multiplied out, so `x ** 2` equals `x * x` and results JavaScript gives
  exactly stay exact. Other exponents are within about 2e-5 relative. A result
  smaller than about 1e-38 or larger than about 2e38 in magnitude can come out
  as 0 or `Infinity`, as with `exp`.

### Docs

- The guide states that the `f64` forms of `sin`, `cos`, `tan`, `tanh`, `exp`,
  `log` and `pow` compute in `f32`, with `f32`'s range and precision: an `f64`
  operand beyond about ±3.4e38 becomes `Infinity`, and rounding an operand to
  `f32` can outweigh the approximation. The behaviour is unchanged.

### Examples

- The demo's gain-meter example takes its gain in dB, converted with
  `10 ** (gainDb[i] / 20)`.

## 0.3.0 — 2026-09-14

Faster repeated offline audio tests, fixes for audio calculations and UI/MIDI
messages, and optional preset identity checks. This release includes
compatibility changes; check the affected APIs below when upgrading from 0.2.x.

### Breaking

**Array messages and SysEx require memory for the requested queue capacity.**
An array event at the defaults requires 16 MiB of audio processing memory, plus
transport memory. A SysEx port at the defaults requires 256 KiB of audio
processing memory, plus transport memory. Large configurations can exceed the
memory budget or the device's available memory. Set `payloadCapacity` to the
largest array you send in one message, in bytes, and `capacity` to the number of
messages the queue should retain. For 128 float samples, `payloadCapacity: 512`
is sufficient. Oversized arrays are truncated to that aligned per-message
limit; excess queued messages discard the oldest entries and count the loss.

**A processor `.uwk.ts` cannot export extra definitions.** A file containing
`process()` rejects additional value, type, default, and re-exports with
`uwk-export-unsupported`. Put constants, functions, and types shared with the UI
in a separate `.ts` or shared `.uwk.ts` file, then import them into the processor.
A shared `.uwk.ts` file without `process()` can export definitions.

For example, a type exported from a processor file in 0.2.x:

```ts
// Before: inside a .uwk.ts file that also contains process(...).
export type Setting = { value: number };
```

moves to a shared module:

```ts
export const LEVEL = 0.375;
export type Setting = { value: number };
```

The processor imports it, and the UI can import the same type and constant:

```ts
import { LEVEL, type Setting } from "./shared.ts";
const setting = event<Setting>({ from: "main" });
const held = state.f32(LEVEL).named();
const out = audioOutput({ channels: 1, name: "main" });
process(() => {
  setting.onReceive(({ value }) => held.write(value));
  forSample((i) => {
    out.ch(0)[i] = held;
  });
});
```

**Buffers cannot be published with `.expose({ publish: ... })`.** This setting
fails at build time with `buffer-publish-unsupported`. To display a meter or
another individual value in the UI, publish a scalar state such as
`state.f32(0).expose({ name, publish })`. To read an entire buffer, use
`node.snapshot()`.

**Analysis files are opt-in.** Production builds omit graph and other analysis
files by default. If your tooling reads those files, enable
`unworklet({ emitAnalysisArtifacts: true })`. Serialization stops with a warning
when its estimated 8 MiB budget is exceeded; this is not an exact output-file-size
limit.

**SysEx messages must fit the supported size.** Main-thread `send()` and offline
input reject messages over 1,020 bytes on ports that accept SysEx
(`sysex-payload-too-large`). Main-thread `send()` also rejects SysEx on a port
that does not accept it (`sysex-unsupported-port`); declare a SysEx handler on
ports you send it to. Follow the device protocol to split large transfers into
complete messages within the limit. For outbound `emitIf`, a length known to
exceed the source buffer or size limit is a build error; an invalid runtime
length discards the whole message and increments its diagnostic count. The
source buffer itself can be larger than the emitted message.

**SIMD buffer operations require at least four elements.** `loadVec` and
`storeVec` on smaller buffers report `simd-buffer-too-small`. Increase the buffer
size or use scalar `read` and `write` operations.

**Hand-built `RenderOfflineResult` values need `diagnostics`.** If a test creates
its own result object, add
`diagnostics: { scrubbedSamples: 0, droppedSysexMessages: 0 }`, or use
`RenderResultLike` from `@unworklet/test`, where those diagnostics are optional.
Code that compares a complete render result must also account for this field.
The other exported shapes affected by required additions are:

| Hand-built value or implementation     | Required addition                                               |
| -------------------------------------- | --------------------------------------------------------------- |
| `InspectionResult` / `DecodedSnapshot` | `processorId: string \| null`; use `null` for an ID-less preset |
| `CompileInstance`                      | `scrubbedSamples()` and `droppedSysexMessages()` methods        |
| `DevNodeHandle.devDump()` mock         | Return `{ slots, scrubbedSamples }`, as described below         |

**`devDump()` returns an object.** Read `(await handle.devDump()).slots` to access
the slot list. The returned object also contains `scrubbedSamples`.

**Some names are reserved in `.uwk.ts` files.** A conflicting declaration or
import reports `uwk-reserved-binding`; rename it or use an import alias.
`defineProcessor` is reserved in every `.uwk.ts` file. In files using automatic
audio I/O, `input`, `out`, `audioInput`, and `audioOutput` are also reserved.
An explicit `const out = audioOutput({...})` declaration remains valid.

**Presets saved with 0.3.0 cannot be read by 0.2.x.** The saved format is v2;
v1 presets remain readable. Keep separate copies if presets must be used with
both versions.

### Added

- **Optional preset identity checks.** Set `options({ id: "my-synth" })` in
  `.uwk.ts`, or pass `{ id: "my-synth" }` to `defineProcessor`. When the preset
  and receiving processor both have an identity, a mismatch is rejected:
  `restore()` returns an identity failure and `renderOffline` throws
  `processor-mismatch`. An ID-less preset or processor does not get this check.
  `inspect()` includes the preset's identity.
- **Less compilation work in repeated offline tests.** `renderOffline` reuses
  the compilation of the same processor object at the same sample rate within a
  process. Each render has independent state. No additional cache option is required.
- **Render diagnostics.** `scrubbedSamples` counts non-finite output samples
  replaced with zero. `droppedSysexMessages` counts invalid outbound SysEx
  messages discarded by the renderer. Healthy renders report zero for both.
- **Simpler test fixtures.** `@unworklet/test` matchers accept `RenderResultLike`
  objects without requiring the diagnostic fields.

### Fixed

- **Replying to a UI message can no longer corrupt the input being processed
  or stop the processor.** Multiple replies and subsequent reads of the same
  message are supported, including MIDI and SysEx handlers.
- **Nested calculations and SIMD stores preserve their computed values.**
  Fixes cover arithmetic, interpolation, noise, and calculated vector offsets.
  Out-of-range SIMD offsets clamp to valid positions in the buffer.
- **Event and MIDI delivery stays consistent during concurrent use.** Fixes
  address duplicates, mixed message contents, payloads overwriting other queued
  payloads, and false overflow reports during extended use. Callback reentrancy,
  exceptions, and disposal are covered by the corresponding regressions.
- **Event and MIDI reception continues in a hidden tab.** Browser scheduling
  and queue capacity still limit how much traffic an app can retain. Excess
  traffic can discard older messages and is reported by overflow diagnostics.
- **The postMessage compatibility path reduces repeated allocation.** It
  remains available when SharedArrayBuffer is unavailable, but does not provide
  an allocation-free or GC-free guarantee on the audio thread.
- **Very small feedback values in delay/reverb buffers are flushed to zero.**
  Non-finite audio output is also replaced with zero and counted in
  `scrubbedSamples`; calculations inside the processor retain their semantics.
- **Invalid runtime SysEx lengths no longer stop audio processing.** Negative
  or oversized lengths discard the entire message and increment diagnostics.
- **Explicit node type annotations work with `createNode()`.** Both
  `UnworkletNode<typeof processor>` and
  `UnworkletNode<typeof import("./synth.uwk.ts?worklet")>` preserve the declared
  parameter names, message payload types, and event/MIDI directions.
- **Boolean buffers display the correct lengths and indexes in `inspect()`.**
  Preset migration helpers also read and write their logical elements correctly.
- **Explicit-core processors can have both named and default exports.** A
  `.processor.ts` using a named processor declaration followed by
  `export default wave;` is accepted as one processor. This differs from the `.uwk.ts` export
  restriction described above.
- **Missing import extensions get actionable errors.** An extensionless local
  import reports the rule and, when the target exists, the import path to use.
- **Builds remove temporary files left by terminated unworklet build processes.**
- **SysEx injection from the DevTools MIDI panel reaches the processor.**
  Malformed byte values produce a warning.

### Examples

#### Three renders, one compilation, independent state

Load the processor once and reuse that object:

```ts
import { loadUwkProcessor } from "@unworklet/lang";
import { renderOffline } from "@unworklet/offline";

const processor = await loadUwkProcessor("./counter.uwk.ts");
const config = { sampleRate: 48000, duration: 128 / 48000 };

const first = await renderOffline(processor, config);
const second = await renderOffline(processor, config);
const third = await renderOffline(processor, config);
```

The `counter.uwk.ts` used here emits a ramp:

```ts
const count = state.f32(0);
const out = audioOutput({ channels: 1, name: "main" });
process(() =>
  forSample((i) => {
    out.ch(0)[i] = count / 128;
    count.write(count + 1);
  }),
);
```

These three renders call `WebAssembly.compile` three times in 0.2.0 and once in
0.3.0. Each output starts at `0`; the counter does not continue from the previous
render. Caching requires the same processor object and sample rate within one
process.

#### Reply to a UI message, then continue using its value

`value-message.uwk.ts`:

```ts
const control = event<{ value: number }>({ from: "main" });
const ack = event<{ value: number }>({ to: "main" });
const later = event<{ value: number }>({ to: "main" });
const held = state.f32(0).named();
const out = audioOutput({ channels: 1, name: "main" });

process(() => {
  control.onReceive(({ value }) => {
    ack.emitIf(bool(true), { value });
    held.write(value * 2);
    later.emitIf(bool(true), { value: value + 1 });
  });
  forSample((i) => {
    out.ch(0)[i] = held;
  });
});
```

Application code:

```ts
node.events.ack.on(({ value }) => console.log("ack", value));
node.events.later.on(({ value }) => console.log("later", value));
node.events.control.emit({ value: 0.25 });
```

With `{ value: 0.25 }`, 0.2.0 fails to finish the 128-sample render within the
comparison's eight-second deadline. Version 0.3.0 returns `ack.value === 0.25`,
`later.value === 1.25`, and 128 output samples equal to `0.5`.

#### Array contents stay paired with their message IDs

Declare an input event in the processor:

```ts
const upload = event<{ id: number; samples: Float32Array }>({
  from: "main",
  capacity: CAPACITY_32,
  payloadCapacity: 16,
});
```

If 17 messages arrive before the processor handles the next block:

```ts
for (let id = 0; id < 17; id++) {
  node.events.upload.emit({
    id,
    samples: new Float32Array([id, id + 0.25, -id, id + 0.5]),
  });
}
```

In 0.2.0, the first received ID can be `0` while its array is
`[16, 16.25, -16, 16.5]`. Version 0.3.0 retains all 17 ID/array pairs, starting
with ID `0` and `[0, 0.25, 0, 0.5]`. Seventeen messages fit the configured
32-message capacity. Set `payloadCapacity` for the required per-message bytes;
retaining more messages also requires more memory, as described under Breaking.

#### Finite returned audio does not mean the DSP avoided invalid calculations

This `.uwk.ts` deliberately divides zero by zero:

```ts
const numerator = state.f32(0);
const denominator = state.f32(0);
const out = audioOutput({ channels: 1, name: "main" });
process(() =>
  forSample((i) => {
    out.ch(0)[i] = numerator / denominator;
  }),
);
```

For 128 mono samples, 0.2.0 returns NaNs. Version 0.3.0 returns zeros and reports
`result.diagnostics.scrubbedSamples === 128`. A test for valid DSP should include
both assertions:

```ts
expectNoNaN(result); // Passes: the invalid output was replaced with zero.
expect(result.diagnostics.scrubbedSamples).toBe(0); // Fails for this 0/0 example.
```

The first assertion passes for this example; the second fails. The diagnostic
reveals the invalid calculation that output replacement would otherwise hide.

#### Name a node's type before assigning it

```ts
import { createNode, type UnworkletNode } from "@unworklet/core";
import processor from "./value-message.uwk.ts?worklet";

export async function connect(context: AudioContext) {
  let node: UnworkletNode<typeof import("./value-message.uwk.ts?worklet")>;
  node = await createNode(context, processor);
  node.events.control.emit({ value: 0.25 });
  return node;
}
```

The assignment fails with TS2322 in 0.2.0 and succeeds in 0.3.0. The alternative
`UnworkletNode<typeof processor>` also works. A malformed payload such as
`{ value: "0.25" }` or an undeclared port remains a type error.

## 0.2.0 — 2026-08-17

Adds `and` / `or` / `noiseSource`, headless multi-file `.uwk.ts` rendering, and a
one-command install for the agent guide. Type-level narrowing and a DevTools peer
bump make this a breaking release — read the migration notes before upgrading.

### Breaking

**DevTools panels now require `@vitejs/devtools` 0.4.x.** The `@vitejs/devtools-kit`
peer moved from the exact pin `0.3.3` to `^0.4.0`. The 0.3 line pinned to Vite 6/7,
so a consumer on Vite 8 could not install at all. Upgrade the whole DevTools stack
together — host, kit, and the four adapters — because the RPC scope prefix they
share changed with the underlying `devframe` major:

```
npm i -D @vitejs/devtools@^0.4 @vitejs/devtools-kit@^0.4 \
         @vitejs/devtools-vite@^0.4 @vitejs/devtools-rolldown@^0.4 \
         @vitejs/devtools-oxc@^0.4 @vitejs/devtools-vitest@^0.4
```

Mixing majors leaves every panel rendering empty rather than erroring, so check
the panel after upgrading. If you do not use the DevTools panel, the peer is
optional and nothing is required of you.

**`node.midi.<name>` is now narrowed by port direction.** It used to expose the
full surface regardless of direction, so a wrong-direction call type-checked and
then threw at runtime. Now an inbound port (`from: "main"`) offers `.send` /
`.connectFromWebMIDI` and an outbound port (`to: "main"`) offers `.onEvent`:

```ts
const arpOut = event.midi({ to: "main", name: "arpOut" });

node.midi.arpOut.send({ type: "noteOn", ... }); // 0.1.0: compiled, threw at runtime
                                                // 0.2.0: compile error
node.midi.arpOut.onEvent("noteOn", handler);    // the correct call for an out port
```

Code that already called the right method is unaffected.

**`node.events.<name>` payloads and `node.state.<name>` values are now typed.**
Both used to degrade to `unknown` even though the generated `?worklet` witness
carried the declared shape, which forced casts. They now recover the declared
types, so a cast that used to compile may now conflict, and a typo that used to
pass now fails:

```ts
const meter = event<{ peak: number }>({ to: "main", name: "meter" });

node.events.meter.on((p) => p.peak); // 0.1.0: unknown, needed a cast. 0.2.0: number
node.events.meter.on((p) => p.pk); // 0.1.0: compiled. 0.2.0: Property 'pk' does not exist
```

Remove the casts; fix what the new types reject. One gap remains: if two
processors in a project share a file basename (`a/tone.uwk.ts` and
`b/tone.uwk.ts`), only one of them gets the typed surface and the other still
resolves to `unknown` — see [#46](https://github.com/escentier/unworklet/issues/46).

**`unworklet-tsc` now type-checks against real processor types on a cold
checkout, so it can surface errors it previously hid.** It generates
`.unworklet/worklets.d.ts` itself at startup instead of waiting for a `vite build`
to write it. Before, a first run on a fresh clone fell back to the wildcard
`CompiledProcessor<unknown>` and silently passed genuine mistakes. A build that
passed on 0.1.0 can therefore fail on 0.2.0 — the errors were always real.

Two costs come with it. Every run compiles every `.uwk.ts` in your tsconfig, warm
or cold — there is no caching — which adds a few hundred milliseconds per
processor. And a `.uwk.ts` that cannot be compiled **at all** now fails the run,
even when `tsc` itself reports no type error: the file is named with the reason,
and the exit code is non-zero, because the alternative is passing a typecheck on
a witness known to be incomplete. A file that legitimately has no `process()` (a
subgraph library) is not a failure unless something imports it as a processor.

**`uwkImportSpecifiers` is now `uwkImportRefs`, and takes emitted JS.** The
`@unworklet/lang` helper returned `string[]` from lowered `.uwk.ts` source; it
returns `{ spec, lazy }[]` from the module's _emitted_ JavaScript. Reading the
emit rather than the declarations is what lets a subgraph reached only through
`instantiate()` be discovered, and `lazy` marks the edges that resolve through
`import()`. If you called it directly, read `.spec` off each entry and pass the
emit.

**Processors that declare an inbound `event` / `message` with payload fields get
a new `schemaHash`.** Inbound payload fields carry a per-field wire type now (see
Fixed), and the schema hash covers declarations, so it changes for those
processors only. Two consequences:

- Saved snapshot blobs still restore. The blob format is unchanged, and a blob
  whose hash no longer matches falls back to restoring slots by name, which is
  every slot — the changed declaration is not a snapshot slot.
- **A `migrations` chain anchored on the old hash stops running** for those
  processors, because no chain step reaches the new hash. Re-anchor the final
  `to` of your chain to the new `schemaHash` (read it from
  `CompiledProcessor.schemaHash`).

### Added

- **`and(a, b)` / `or(a, b)` boolean primitives**, plus `Node#and` / `Node#or`.
  In `.uwk.ts`, `&&` and `||` between two `Node<"bool">` lower to them, and a
  bare `state.bool` operand reads first, so `a && b` over two states works. Both
  operands always evaluate — WASM has no branch-free short-circuit — and neither
  does `select(cond, a, b)`, which picks a value rather than guarding
  evaluation. Nothing in the DSL skips an operand, so make every operand safe to
  evaluate (clamp the divisor, hoist the read) rather than expecting a
  conditional to skip it.
- **`noiseSource({ seed })`** — an xorshift32 PRNG declaration primitive; call
  `.next()` per sample. Wired into the `.uwk.ts` ambient surface.
- **`loadUwkProcessor(path)` in `@unworklet/lang`** — loads a `.uwk.ts` and its
  sibling `.uwk.ts` subgraph imports to a `CompiledProcessor`, so `renderOffline`
  can render a multi-file processor with no bundler.
- **The agent guide installs with one command**, giving an agent the DSL reference,
  setup, type-checking, testing, and DevTools docs. It detects the coding agents you
  have — Claude Code, Codex, Cursor, opencode, Zed, Copilot and others — and installs
  for each:

  ```sh
  npx skills add https://github.com/escentier/unworklet/tree/main/skills/unworklet
  ```

- **`unworklet-tsc` self-seeds `.unworklet/tsconfig.json`**, so a cold clone whose
  tsconfig `extends` it no longer fails with TS5083 before anything has run.
- `@unworklet/lang` additionally exports `seedUnworkletDir`, `GENERATED_TSCONFIG`,
  `isUwkSource`, `lowerUwkSource`, `materializeLowered`, `importLoweredEntry`,
  `deriveExportName`, `uwkImportRefs`, `workletDts`, and `workletsDts` for tooling
  built on top of it.

### Fixed

- **Fractional numbers sent from the main thread no longer truncate to zero.**
  An inbound `event` / `message` payload field rode a uniform i32 wire, so
  `emit({ gain: 0.8 })` arrived as `0`; boolean fields only worked by accident.
  The wire type is now decided per field — `number` defaults to f32 and keeps its
  fraction, `boolean` seals to bool when consumed in a boolean position.
- **`@unworklet/test`'s chain matchers now type-check for vitest 4 consumers**
  (`@vitest/expect` added as a required peer). The chain entry point augments
  `@vitest/expect`'s `Matchers` interface, so without it installed the
  augmentation had nothing to attach to and `expect(result).toBeSilent()` failed
  to compile with TS2664. Declaring the peer turns that into an install error.
- **DevTools panels render again after the 0.4 upgrade** — the page bridge used
  the pre-0.4 anonymous-RPC prefix and the panel bundle was still built against
  the 0.3 kit, so an authenticated session showed empty panels.
- **`unworklet-tsc` reports the right line and column.** Diagnostics were
  resolved against the virtual module's text, so every error landed a few lines
  above its real position.
- **`&&` / `||` / `?:` over bare state no longer crash the lowering.** `if (a && b)`,
  `(a && b) ? x : y`, `a && b && c`, and `cond ? x : y` with bare-state operands
  threw `and(...).read is not a function`: TypeScript types `State<T> && State<T>`
  as `State<T>`, so the auto-read pass added a `.read()` to an expression the
  operator pass had already replaced with `and(…)`.
- **A multi-file `.uwk.ts` graph that fails to load reports what went wrong
  instead of failing later and elsewhere.** A cycle between two eagerly-imported
  subgraphs surfaced as a raw `ReferenceError` about a deleted temp file; a
  failure under a lazy edge left temp paths recorded but never written, so a
  later static import of the same file was pointed at a file that does not exist;
  and an interrupted load could record a helper as loaded that never was, making
  a subsequent edit to it fail permanently until the process restarted.
- `.uwk.ts` bare-state auto-read now fires in three more positions it missed: a
  buffer index synthesized by `if` sugar, an object-literal shorthand in an
  `emit` payload (`{ peak }`), and a property-name position that previously
  crashed the pass.
- Subgraph types resolve across sibling `.uwk.ts` files.
- Passing a `Param` where a `Node` is expected now fails at graph capture with a
  message naming `Param` and the `param[i]` fix, instead of a misleading `i64`
  overload error.
- `unwrapAst` reports an actionable message for `undefined` / `null` / non-object
  input instead of a bare property access failure.
- The generated tsconfig seeds `module` / `moduleResolution`, so the ambient
  authoring identifiers keep their types in a consumer project.
- The demo handles generator-style processors that declare no audio input.

### Docs

The agent-facing guide (`skills/unworklet/`) was rewritten around `.uwk.ts` as the
primary authoring form and then corrected across five rounds of building real
projects from the guide alone — API names, commands, setup order, and every code
sample now match the implementation. CI compiles every complete example in it.

The guide also documents a `vitest` interaction it cannot fix from inside the
plugin: with the DevTools panel enabled, a `vitest` run hangs 10 seconds at close
(`close timed out after 10000ms`). Gate the DevTools plugins out under `VITEST`
in your own `vite.config.ts` — `setup.md` and `devtools.md` show the two lines.

The design-time specification that drove the v1.0.0 build was deleted, along with
`llms.txt`. Both restated behaviour that `skills/unworklet/` describes, without
being verified against it, and both had drifted. `docs/` now holds history only:
the decisions log and the RFCs. Recover the deleted chapters from git history at
the `v0.1.0` tag if you need them.

## 0.1.0 — 2026-06-28

First public release of the five packages.

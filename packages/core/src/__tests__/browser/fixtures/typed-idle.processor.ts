/**
 * Browser e2e fixture: declares typed-array events (default capacity /
 * payloadCapacity, 16 MiB of content) and a sysex-emitting MIDI output, and
 * never emits on either.
 */

import { audioOutput, defineProcessor, event, forSample, i32, state } from "../../../index.ts";

export const typedIdle = defineProcessor(() => {
  const out = audioOutput({ channels: 1, name: "main" });
  const buf = state.buffer.f32({ size: 128 });
  const bytes = state.buffer.u8({ size: 16 });
  const frame = event<{ samples: Float32Array }>({ to: "main", name: "frame" });
  const sysex = event.midi({ to: "main", name: "sysex" });
  const blocks = state.i32(0).named("blocks");
  return {
    process: () => {
      blocks.write(blocks.read().add(1));
      const never = blocks.read().lt(0);
      frame.emitIf(never, { atSample: 0, samples: buf, length: i32(128) });
      sysex.emitIf(never, { type: "sysex", data: bytes, length: i32(16), atSample: 0 });
      forSample((i) => out.ch(0).at(i).write(0));
    },
  };
});

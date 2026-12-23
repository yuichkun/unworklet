/**
 * Browser e2e fixture: emits one event and one MIDI noteOn only on render
 * quanta 10 / 20 / 30, so a test can choose to subscribe before, between, or
 * after the emits.
 */

import { audioOutput, defineProcessor, event, forSample, state } from "../../../index.ts";

export const sparse = defineProcessor(() => {
  const out = audioOutput({ channels: 1, name: "main" });
  const beat = event<{ block: number }>({ to: "main", name: "beat" });
  const notes = event.midi({ to: "main", name: "notes" });
  const blocks = state.i32(0).named("blocks");
  return {
    process: () => {
      blocks.write(blocks.read().add(1));
      const b = blocks.read();
      const fire = b.eq(10).or(b.eq(20)).or(b.eq(30));
      beat.emitIf(fire, { atSample: 0, block: b });
      notes.emitIf(fire, {
        type: "noteOn",
        channel: 0,
        note: b.add(50),
        velocity: 100,
        atSample: 0,
      });
      forSample((i) => out.ch(0).at(i).write(0));
    },
  };
});

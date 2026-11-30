/**
 * `encodeWav` takes Float32Array[] channels and returns WAV bytes via a
 * `wavefile` wrapper. Round-trip tests verify WAV spec compliance: encodeWav
 * output → wavefile read → sample bit-exact recovery + RIFF header check.
 *
 * `wavefile` is used for its first-class WAV spec compliance: automatic
 * `WAVE_FORMAT_EXTENSIBLE` switching for 24-bit and multi-channel output,
 * dwChannelMask support, and full ADPCM/Alaw/Mulaw coverage.
 */

import { expect, test } from "vite-plus/test";
import { WaveFile } from "wavefile";

import { decodeWav } from "./decodeWav.ts";
import { encodeWav } from "./encodeWav.ts";

const decodeWavToChannels = (
  bytes: Uint8Array,
): { channels: Float32Array[]; sampleRate: number; bitDepth: string } => {
  const wf = new WaveFile();
  wf.fromBuffer(bytes);
  const samples = wf.getSamples(false, Float32Array) as unknown as Float32Array | Float32Array[];
  const channels = Array.isArray(samples) ? samples : [samples];
  const fmt = wf.fmt as { sampleRate: number };
  return {
    channels: channels.map((c) => new Float32Array(c)),
    sampleRate: fmt.sampleRate,
    bitDepth: wf.bitDepth,
  };
};

const monoBlock = (value: number, length = 128): Float32Array => {
  const data = new Float32Array(length);
  data.fill(value);
  return data;
};

/** The stored integer sample values of a mono WAV (Float64Array, so 32-bit values stay exact). */
const storedIntegers = (bytes: Uint8Array): number[] => {
  const wf = new WaveFile();
  wf.fromBuffer(bytes);
  return Array.from(wf.getSamples(false, Float64Array) as unknown as Float64Array);
};

test("`encodeWav` returns a Uint8Array carrying a valid RIFF / WAVE header", () => {
  const wav = encodeWav([monoBlock(0.5)], 48000);
  expect(wav).toBeInstanceOf(Uint8Array);
  expect(String.fromCharCode(wav[0]!, wav[1]!, wav[2]!, wav[3]!)).toBe("RIFF");
  expect(String.fromCharCode(wav[8]!, wav[9]!, wav[10]!, wav[11]!)).toBe("WAVE");
});

test("`encodeWav` default bitDepth = '32f' (= IEEE Float)", () => {
  const wav = encodeWav([monoBlock(0.5)], 48000);
  const decoded = decodeWavToChannels(wav);
  expect(decoded.bitDepth).toBe("32f");
});

test("`encodeWav` round-trip preserves mono Float32 samples bit-exact (= 32f default)", () => {
  const input = new Float32Array(128);
  for (let i = 0; i < 128; i++) input[i] = i / 128;
  const wav = encodeWav([input], 48000);
  const decoded = decodeWavToChannels(wav);
  expect(decoded.sampleRate).toBe(48000);
  expect(decoded.channels.length).toBe(1);
  expect(decoded.channels[0]).toEqual(input);
});

test("`encodeWav` round-trip preserves stereo channel separation (= interleaved write + de-interleave read)", () => {
  const left = new Float32Array(128);
  const right = new Float32Array(128);
  for (let i = 0; i < 128; i++) {
    left[i] = i / 128;
    right[i] = 1 - i / 128;
  }
  const wav = encodeWav([left, right], 48000);
  const decoded = decodeWavToChannels(wav);
  expect(decoded.channels.length).toBe(2);
  expect(decoded.channels[0]).toEqual(left);
  expect(decoded.channels[1]).toEqual(right);
});

test("`encodeWav` carries the requested sampleRate (= 44100 vs 48000 vs 96000)", () => {
  for (const sampleRate of [44100, 48000, 96000]) {
    const wav = encodeWav([monoBlock(0.5)], sampleRate);
    expect(decodeWavToChannels(wav).sampleRate).toBe(sampleRate);
  }
});

test("`encodeWav` with bitDepth '16' produces 16-bit PCM (= header)", () => {
  const wav = encodeWav([monoBlock(0.5)], 48000, { bitDepth: "16" });
  expect(decodeWavToChannels(wav).bitDepth).toBe("16");
});

test("`encodeWav` with bitDepth '24' produces 24-bit PCM", () => {
  const wav = encodeWav([monoBlock(0.5)], 48000, { bitDepth: "24" });
  expect(decodeWavToChannels(wav).bitDepth).toBe("24");
});

test("`encodeWav` with bitDepth '64' produces 64-bit Float (= IEEE Double)", () => {
  const input = new Float32Array(128);
  for (let i = 0; i < 128; i++) input[i] = i / 128;
  const wav = encodeWav([input], 48000, { bitDepth: "64" });
  const decoded = decodeWavToChannels(wav);
  expect(decoded.bitDepth).toBe("64");
  expect(decoded.channels[0]).toEqual(input);
});

test("`encodeWav` supports multi-channel (= 5.1 = 6 ch) via WAVE_FORMAT_EXTENSIBLE auto-switch", () => {
  const channels: Float32Array[] = [];
  for (let c = 0; c < 6; c++) {
    const ch = new Float32Array(128);
    ch.fill(c * 0.1);
    channels.push(ch);
  }
  const wav = encodeWav(channels, 48000);
  const decoded = decodeWavToChannels(wav);
  expect(decoded.channels.length).toBe(6);
  for (let c = 0; c < 6; c++) {
    expect(decoded.channels[c]).toEqual(channels[c]);
  }
});

test.each([
  ["8", [128, 192, 64, 255, 0, 160]],
  ["16", [0, 16384, -16384, 32767, -32768, 8192]],
  ["24", [0, 4194304, -4194304, 8388607, -8388608, 2097152]],
  ["32", [0, 1073741824, -1073741824, 2147483647, -2147483648, 536870912]],
] as const)(
  "`encodeWav` bitDepth '%s' stores -1..1 audio at the integer full scale",
  (bitDepth, stored) => {
    const wav = encodeWav([Float32Array.of(0, 0.5, -0.5, 1, -1, 0.25)], 48000, { bitDepth });
    expect(decodeWavToChannels(wav).bitDepth).toBe(bitDepth);
    expect(storedIntegers(wav)).toEqual(stored);
  },
);

test("`encodeWav` integer depths clamp samples beyond full scale and store NaN as silence", () => {
  const input = Float32Array.of(1.5, -2, Infinity, -Infinity, NaN);
  expect(storedIntegers(encodeWav([input], 48000, { bitDepth: "16" }))).toEqual([
    32767, -32768, 32767, -32768, 0,
  ]);
  expect(storedIntegers(encodeWav([input], 48000, { bitDepth: "8" }))).toEqual([
    255, 0, 255, 0, 128,
  ]);
});

test.each(["8", "16", "24", "32"] as const)(
  "`encodeWav` bitDepth '%s' round-trips stereo audio through decodeWav within half a step",
  (bitDepth) => {
    const scale = 2 ** (Number(bitDepth) - 1);
    const zero = bitDepth === "8" ? 128 : 0;
    const left = Float32Array.from({ length: 256 }, (_, i) => Math.sin(i * 0.1) * 0.9);
    const right = left.map((v) => -v / 2);
    const decoded = decodeWav(encodeWav([left, right], 44100, { bitDepth }));
    expect(decoded.sampleRate).toBe(44100);
    // decodeWav carries the stored integers in a Float32Array, whose 24-bit
    // mantissa, not the step, bounds the precision of a 32-bit file.
    const tolerance = Math.max(0.5 / scale, 2 ** -24);
    [left, right].forEach((input, c) => {
      const restored = Array.from(decoded.channels[c]!, (v) => (v - zero) / scale);
      restored.forEach((v, i) => expect(Math.abs(v - input[i]!)).toBeLessThanOrEqual(tolerance));
    });
  },
);

/**
 * `decodeWav` behavior = WAV bytes → Float32Array channels + sampleRate
 * (thin wrapper around `wavefile` read). Paired with encodeWav for round-trip coverage.
 *
 * Raw carry path: wavefile `getSamples` output returned as-is.
 * 32f / 64f → normalized -1..1 values; 16/24/32-bit integer PCM → raw signed int
 * values carried into Float32Array. renderOffline output defaults to 32f,
 * so round-trips are bit-exact.
 */

import { expect, test } from "vite-plus/test";

import { decodeWav } from "./decodeWav.ts";
import { encodeWav } from "./encodeWav.ts";

const monoBlock = (value: number, length = 128): Float32Array => {
  const data = new Float32Array(length);
  data.fill(value);
  return data;
};

test("`decodeWav` round-trip (= 32f default) preserves mono Float32 samples bit-exact", () => {
  const input = new Float32Array(128);
  for (let i = 0; i < 128; i++) input[i] = i / 128;
  const wav = encodeWav([input], 48000);
  const decoded = decodeWav(wav);
  expect(decoded.sampleRate).toBe(48000);
  expect(decoded.channels.length).toBe(1);
  expect(decoded.channels[0]).toEqual(input);
});

test("`decodeWav` round-trip preserves stereo channel separation (= L != R)", () => {
  const left = new Float32Array(128);
  const right = new Float32Array(128);
  for (let i = 0; i < 128; i++) {
    left[i] = i / 128;
    right[i] = 1 - i / 128;
  }
  const wav = encodeWav([left, right], 48000);
  const decoded = decodeWav(wav);
  expect(decoded.channels.length).toBe(2);
  expect(decoded.channels[0]).toEqual(left);
  expect(decoded.channels[1]).toEqual(right);
});

test("`decodeWav` carries the requested sampleRate (= 44100 vs 48000 vs 96000)", () => {
  for (const sampleRate of [44100, 48000, 96000]) {
    const wav = encodeWav([monoBlock(0.5)], sampleRate);
    expect(decodeWav(wav).sampleRate).toBe(sampleRate);
  }
});

test("`decodeWav` round-trip 64f (= IEEE Double) preserves Float samples bit-exact", () => {
  const input = new Float32Array(128);
  for (let i = 0; i < 128; i++) input[i] = i / 128;
  const wav = encodeWav([input], 48000, { bitDepth: "64" });
  const decoded = decodeWav(wav);
  expect(decoded.channels[0]).toEqual(input);
});

test("`decodeWav` decodes 5.1 multi-channel (= EXTENSIBLE) into 6 channels", () => {
  const channels: Float32Array[] = [];
  for (let c = 0; c < 6; c++) {
    const ch = new Float32Array(128);
    ch.fill(c * 0.1);
    channels.push(ch);
  }
  const wav = encodeWav(channels, 48000);
  const decoded = decodeWav(wav);
  expect(decoded.channels.length).toBe(6);
  for (let c = 0; c < 6; c++) {
    expect(decoded.channels[c]).toEqual(channels[c]);
  }
});

test("`decodeWav` throws on invalid input (= non-WAV bytes)", () => {
  const garbage = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  expect(() => decodeWav(garbage)).toThrow();
});

/** WAV with a `WAVE_FORMAT_EXTENSIBLE` fmt chunk (as `ffmpeg -c:a pcm_f32le` writes). */
const extensibleWav = (
  subFormat: 1 | 3,
  write: (dv: DataView, o: number) => void,
  length: number,
  numChannels = 1,
): Uint8Array => {
  const bits = 32;
  const bytes = 4;
  const dataBytes = length * bytes;
  const dv = new DataView(new ArrayBuffer(68 + dataBytes));
  const ascii = (o: number, s: string) => {
    for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i));
  };
  ascii(0, "RIFF");
  dv.setUint32(4, 60 + dataBytes, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  dv.setUint32(16, 40, true);
  dv.setUint16(20, 0xfffe, true);
  dv.setUint16(22, numChannels, true);
  dv.setUint32(24, 48000, true);
  dv.setUint32(28, 48000 * bytes * numChannels, true);
  dv.setUint16(32, bytes * numChannels, true);
  dv.setUint16(34, bits, true);
  dv.setUint16(36, 22, true);
  dv.setUint16(38, bits, true);
  dv.setUint32(40, 4, true);
  dv.setUint32(44, subFormat, true);
  dv.setUint16(48, 0, true);
  dv.setUint16(50, 0x10, true);
  [0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71].forEach((b, i) => dv.setUint8(52 + i, b));
  ascii(60, "data");
  dv.setUint32(64, dataBytes, true);
  for (let i = 0; i < length; i++) write(dv, 68 + i * bytes);
  return new Uint8Array(dv.buffer);
};

test("`decodeWav` reads EXTENSIBLE 32-bit IEEE float as float values", () => {
  const samples = [0, 0.25, -0.5, 0.75];
  const wav = extensibleWav(3, (dv, o) => dv.setFloat32(o, samples[(o - 68) / 4]!, true), 4);
  expect(Array.from(decodeWav(wav).channels[0]!)).toEqual(samples);
});

test("`decodeWav` keeps EXTENSIBLE 32-bit integer PCM as raw signed ints", () => {
  const ints = [0, 2 ** 30, -(2 ** 30), -(2 ** 31)];
  const wav = extensibleWav(1, (dv, o) => dv.setInt32(o, ints[(o - 68) / 4]!, true), 4);
  expect(Array.from(decodeWav(wav).channels[0]!)).toEqual(ints);
});

test("`decodeWav` de-interleaves EXTENSIBLE 32-bit float stereo", () => {
  const interleaved = [0.5, -1, 0.25, 0.125];
  const wav = extensibleWav(3, (dv, o) => dv.setFloat32(o, interleaved[(o - 68) / 4]!, true), 4, 2);
  const decoded = decodeWav(wav);
  expect(decoded.channels.map((c) => Array.from(c))).toEqual([
    [0.5, 0.25],
    [-1, 0.125],
  ]);
  expect(decoded.sampleRate).toBe(48000);
});

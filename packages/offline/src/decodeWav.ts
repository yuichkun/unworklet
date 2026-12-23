/**
 * WAV byte decoder helper for the `renderOffline` round-trip, exported from
 * `@unworklet/offline` alongside its counterpart encodeWav. It uses `wavefile`
 * (rochars/wavefile) internally for best-in-class WAV spec compliance:
 * `WAVE_FORMAT_EXTENSIBLE`, RIFX (big-endian), ADPCM/Alaw/Mulaw, and every bit
 * depth recognized.
 *
 * The raw carry path returns `wavefile.getSamples(false, Float32Array)`
 * verbatim: 32f / 64f float WAV yields values already normalized to the -1..1
 * range (a `WAVE_FORMAT_EXTENSIBLE` 32-bit IEEE-float file is decoded here,
 * since wavefile reads it as int32), while 8/16/24/32 int PCM WAV carries the **raw signed int values** in
 * a Float32Array (per the wavefile contract, the consumer normalizes itself,
 * e.g. by dividing by 32768). The round-trip between unworklet renderOffline
 * output (32f by default) and encodeWav (32f by default) is bit-exact.
 */

import wavefile from "wavefile";

const { WaveFile } = wavefile;

export type DecodeWavResult = {
  channels: Float32Array[];
  sampleRate: number;
};

export function decodeWav(bytes: Uint8Array): DecodeWavResult {
  const wf = new WaveFile();
  wf.fromBuffer(bytes);
  const fmt = wf.fmt as { sampleRate: number; numChannels: number };
  if (isExtensibleFloat32(wf.fmt)) {
    // wavefile marks 32-bit samples as float only for format tag 3, so it would
    // read an EXTENSIBLE header naming IEEE float in its SubFormat as int32.
    const raw = (wf.data as { samples: Uint8Array }).samples;
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const littleEndian = wf.container !== "RIFX";
    const frames = Math.floor(raw.byteLength / 4 / fmt.numChannels);
    const channels = Array.from({ length: fmt.numChannels }, (_, c) => {
      const channel = new Float32Array(frames);
      for (let i = 0; i < frames; i++) {
        channel[i] = view.getFloat32((i * fmt.numChannels + c) * 4, littleEndian);
      }
      return channel;
    });
    return { channels, sampleRate: fmt.sampleRate };
  }
  const samples = wf.getSamples(false, Float32Array) as unknown as Float32Array | Float32Array[];
  const channels = Array.isArray(samples)
    ? samples.map((c) => new Float32Array(c))
    : [new Float32Array(samples)];
  return { channels, sampleRate: fmt.sampleRate };
}

const WAVE_FORMAT_EXTENSIBLE = 0xfffe;
const KSDATAFORMAT_SUBTYPE_IEEE_FLOAT = 3;

/**
 * Whether a parsed `wavefile` fmt chunk is `WAVE_FORMAT_EXTENSIBLE` 32-bit IEEE
 * float (the first SubFormat GUID word carries the format tag).
 */
function isExtensibleFloat32(fmt: object): boolean {
  const { audioFormat, bitsPerSample, subformat } = fmt as {
    audioFormat: number;
    bitsPerSample: number;
    subformat: number[];
  };
  return (
    audioFormat === WAVE_FORMAT_EXTENSIBLE &&
    bitsPerSample === 32 &&
    subformat[0] === KSDATAFORMAT_SUBTYPE_IEEE_FLOAT
  );
}

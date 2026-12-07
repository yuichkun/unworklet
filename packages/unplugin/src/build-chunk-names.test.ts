/**
 * Processors in different directories may share a file name
 * (`effects/reverb/index.uwk.ts`, `effects/delay/index.uwk.ts`), and
 * `tone.uwk.ts` / `tone.processor.mjs` share one once their suffixes are
 * stripped. Each processor's `?worklet` URLs must still point at its own
 * worklet chunk and compile worker (issue #239): Rolldown returns one reference
 * for two chunks emitted under the same `name`.
 */
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { build, type Plugin } from "vite-plus";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";

import unworklet from "./index.ts";

const repo = path.resolve(import.meta.dirname, "../../..");
const processorSource = (level: number): string => `
import { audioOutput, defineProcessor, forSample } from "@unworklet/core";
export const tone = defineProcessor(() => {
  const out = audioOutput({ channels: 1, name: "main" });
  return { process: () => forSample(i => out.ch(0).at(i).write(${level})) };
});
`;

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "uwk-chunk-names-"));
  await mkdir(path.join(root, "node_modules/@unworklet"), { recursive: true });
  await symlink(path.join(repo, "packages/core"), path.join(root, "node_modules/@unworklet/core"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

type Output = { type: string; fileName: string; code?: string; imports?: string[] };

/** Build `main.ts` importing each source with `?worklet`; map each export to its URLs' targets. */
const buildApp = async (
  sources: Record<string, number>,
  options?: Parameters<typeof unworklet>[0],
) => {
  const names = Object.keys(sources);
  for (const [file, level] of Object.entries(sources)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), processorSource(level));
  }
  await writeFile(
    path.join(root, "main.ts"),
    names.map((file, i) => `import p${i} from "./${file}?worklet";`).join("\n") +
      `\nexport const processors = [${names.map((_, i) => `p${i}`).join(", ")}];\n`,
  );
  const result = await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [unworklet(options) as Plugin],
    build: {
      write: false,
      minify: false,
      lib: { entry: path.join(root, "main.ts"), formats: ["es"] },
      rollupOptions: { external: [/^@unworklet\/core/] },
    },
  });
  const outputs = (Array.isArray(result) ? result : [result]).flatMap(
    (r) => (r as { output: Output[] }).output,
  );
  const main = outputs.find((o) => o.type === "chunk" && o.fileName.startsWith("main"));
  if (!main?.code) throw new Error("no main chunk");
  const byFile = new Map(outputs.map((o) => [o.fileName, o]));
  // A chunk's code together with the chunks it statically imports.
  const linked = (o: Output | undefined): string =>
    o ? [o.code, ...(o.imports ?? []).map((i) => linked(byFile.get(i)))].join("\n") : "";
  const json = outputs.filter((o) => o.type === "asset" && o.fileName.endsWith(".json"));
  // Each virtual `?worklet` module is inlined into main as one `worklet: {…}` literal.
  const processors = main.code
    .split(/\bworklet: \{/)
    .slice(1)
    .map((block) => {
      const field = (name: string): string =>
        new RegExp(`${name}: (?:new URL\\()?"([^"]+)"`).exec(block)?.[1] ?? "";
      return {
        processorName: field("processorName"),
        worklet: byFile.get(field("moduleUrl")),
        compileWorker: byFile.get(field("compileWorkerUrl")),
        compileWorkerCode: linked(byFile.get(field("compileWorkerUrl"))),
      };
    });
  return { processors, json: json.map((o) => o.fileName).toSorted() };
};

test.each([
  [{ "effects/reverb/index.uwk.ts": 0.25, "effects/delay/index.uwk.ts": 0.5 }],
  [{ "tone.uwk.ts": 0.25, "tone.processor.ts": 0.5 }],
])(
  "same-named processors get their own worklet and compile worker chunks (%o)",
  async (sources) => {
    const { processors } = await buildApp(sources);
    expect(processors).toHaveLength(2);
    const [a, b] = processors as [(typeof processors)[0], (typeof processors)[0]];
    expect(a.worklet?.fileName).not.toBe(b.worklet?.fileName);
    expect(a.compileWorker?.fileName).not.toBe(b.compileWorker?.fileName);
    // Each worklet chunk registers its own processor …
    for (const p of processors) expect(p.worklet?.code).toContain(p.processorName);
    // … and each compile worker compiles its own processor's source.
    const levels = processors.map((p) =>
      Number(/\.write\(([\d.]+)\)/.exec(p.compileWorkerCode)?.[1]),
    );
    expect(levels.toSorted((x, y) => x - y)).toEqual(
      Object.values(sources).toSorted((x, y) => x - y),
    );
  },
  60_000,
);

test("every processor gets its own analysis artifacts, even with identical contents (issue #253)", async () => {
  // Two processors with no warnings both have `[]` diagnostics, and two copies
  // of one processor have identical graph / memory / schema-hash JSON. Assets
  // emitted without a `fileName` are merged by content, so one processor's
  // artifacts went missing.
  const { json } = await buildApp(
    { "a.uwk.ts": 0.25, "b.uwk.ts": 0.5, "c.uwk.ts": 0.25 },
    { emitAnalysisArtifacts: true },
  );
  const kinds = ["diagnostics", "graph", "memory", "schema-hash"];
  expect(json).toEqual(["a", "b", "c"].flatMap((p) => kinds.map((k) => `assets/${p}.${k}.json`)));
}, 60_000);

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { expect, test } from "vite-plus/test";

// The build evaluates processors in its own Vite graph. Run it in native Node so
// Vitest's NODE_ENV and module runner cannot stand in for the parent build's mode.
test("`?worklet` specifiers resolve like Vite imports and build-time evaluation inherits the parent config", () => {
  const root = mkdtempSync(path.resolve(import.meta.dirname, "../__fixtures__/resolution-"));
  try {
    const runner = path.join(root, "run.mjs");
    writeFileSync(
      runner,
      `import { strict as assert } from "node:assert";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { build, createServer } from "vite-plus";
import { audioOutput, compile, defineProcessor, forSample } from "@unworklet/core";
import unworklet from ${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, "index.ts")).href)};

const root = path.join(import.meta.dirname, "app");
await mkdir(path.join(root, "src"), { recursive: true });
await mkdir(path.join(root, "node_modules/dsp-lib"), { recursive: true });
const processor = \`import { audioOutput, defineProcessor, forSample } from "@unworklet/core";
import { LEVEL } from "@constants";
export const tone = defineProcessor(() => {
  const out = audioOutput({ channels: 1, name: "main" });
  return { process: () => forSample(i => out.ch(0).at(i).write(import.meta.env.MODE === "audit" ? LEVEL : 0.25)) };
});
\`;
await writeFile(path.join(root, "tone.processor.mjs"), processor);
await writeFile(path.join(root, "constants.mjs"), "export const LEVEL = 0.75;\\n");
await writeFile(path.join(root, "node_modules/dsp-lib/package.json"), JSON.stringify({ name: "dsp-lib", type: "module" }));
await writeFile(path.join(root, "node_modules/dsp-lib/tone.processor.mjs"), processor);

const expected = Buffer.from((await compile(defineProcessor(() => {
  const out = audioOutput({ channels: 1, name: "main" });
  return { process: () => forSample(i => out.ch(0).at(i).write(0.75)) };
}))).wasm);
const config = {
  root,
  mode: "audit",
  configFile: false,
  logLevel: "silent",
  resolve: { alias: { "@constants": path.join(root, "constants.mjs") } },
};
const buildWasm = async (overrides) => {
  const output = await build({
    ...config,
    ...overrides,
    plugins: [unworklet()],
    build: {
      write: false,
      minify: false,
      lib: { entry: path.join(root, "src/main.mjs"), formats: ["es"] },
      rollupOptions: { external: ["@unworklet/core"] },
    },
  });
  return (Array.isArray(output) ? output : [output]).flatMap(r => r.output).find(o => o.fileName.endsWith(".wasm")).source;
};
const specifiers = {
  "/tone.processor.mjs?worklet": path.join(root, "tone.processor.mjs"),
  "dsp-lib/tone.processor.mjs?worklet": path.join(root, "node_modules/dsp-lib/tone.processor.mjs"),
  "../tone.processor?worklet": path.join(root, "tone.processor.mjs"),
};
const results = [];
for (const [specifier, file] of Object.entries(specifiers)) {
  await writeFile(path.join(root, "src/main.mjs"), \`export { default } from \${JSON.stringify(specifier)};\\n\`);
  assert.deepEqual(Buffer.from(await buildWasm({})), expected, specifier + " must build the parent-mode processor");

  const server = await createServer({ ...config, plugins: [unworklet()], server: { middlewareMode: true, hmr: false, ws: false } });
  try {
    const { worklet } = (await server.ssrLoadModule("/src/main.mjs")).default;
    assert.equal(worklet.moduleUrl, "/@id/__x00__unworklet-worklet:" + file + worklet.moduleUrl.slice(worklet.moduleUrl.indexOf("?")));
  } finally {
    await server.close();
  }
  results.push(specifier);
}

// \`.env\` reaches the WASM exactly when the parent build loads it.
await writeFile(path.join(root, ".env"), "VITE_LEVEL=0.75\\n");
await writeFile(path.join(root, "tone.processor.mjs"), processor.replace('import.meta.env.MODE === "audit"', "import.meta.env.VITE_LEVEL"));
await writeFile(path.join(root, "src/main.mjs"), 'export { default } from "/tone.processor.mjs?worklet";\\n');
const envWasm = async (envFile) => Buffer.from(await buildWasm({ envFile }));
assert.deepEqual(await envWasm(undefined), expected, "the parent's .env must reach the processor");
assert.notDeepEqual(await envWasm(false), expected, "envFile: false must reach the processor");
console.log(JSON.stringify(results));
`,
    );
    const stdout = execFileSync(process.execPath, [runner], {
      cwd: root,
      encoding: "utf8",
      timeout: 90_000,
      env: { ...process.env, NODE_OPTIONS: "" },
    });
    expect(JSON.parse(stdout.trim().split("\n").at(-1)!)).toHaveLength(3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 100_000);

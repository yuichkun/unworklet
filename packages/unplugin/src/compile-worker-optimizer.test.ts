import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { resolveConfig } from "vite-plus";
import { expect, test } from "vite-plus/test";

import unworklet from "./index.ts";
import { COMPILE_WORKER_DEPS, devOptimizeDeps } from "./compile-worker-optimizer.ts";

test("the compile worker's and the worklet entry's dependencies are optimized with the first scan on every Vite", () => {
  // The worklet entry is loaded by `audioWorklet.addModule` at the first
  // `createNode`; discovering its core import only then makes Vite re-optimize
  // and reload the page (issue #260).
  for (const version of ["7.3.5", "8.0.16"]) {
    expect(devOptimizeDeps(version).include).toEqual([
      ...COMPILE_WORKER_DEPS,
      "@unworklet/core/worklet",
    ]);
  }
});

test("a dependency the app excludes from optimization is not included", () => {
  expect(devOptimizeDeps("8.0.16", ["@unworklet/core/worklet"]).include).toEqual([
    ...COMPILE_WORKER_DEPS,
  ]);
});

test("Vite 7's esbuild optimizer keeps the self-check define and admits top-level await", () => {
  expect(devOptimizeDeps("7.3.5").esbuildOptions).toEqual({
    define: { __UNWORKLET_SELFCHECK__: "true" },
    supported: { "top-level-await": true },
  });
});

test("Vite 8 optimizes with Rolldown and gets no esbuild options", () => {
  const options = devOptimizeDeps("8.0.16");
  expect(options.esbuildOptions).toBeUndefined();
  expect(options.rolldownOptions).toEqual({
    transform: { define: { __UNWORKLET_SELFCHECK__: "true" } },
  });
});

test("the dev server optimizes the worklet entry's core import unless the app excludes it", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "uwk-optimize-deps-"));
  const include = async (optimizeDeps: Record<string, unknown>) =>
    (
      await resolveConfig(
        { root, configFile: false, logLevel: "silent", plugins: [unworklet()], optimizeDeps },
        "serve",
      )
    ).optimizeDeps.include;
  try {
    expect(await include({})).toContain("@unworklet/core/worklet");
    expect(await include({ exclude: ["@unworklet/core/worklet"] })).not.toContain(
      "@unworklet/core/worklet",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

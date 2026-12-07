import type { UserConfig } from "vite-plus";

import { selfcheckOptimizerOptions } from "./selfcheck-define.ts";

/**
 * The core entries a processor's compile worker imports besides the processor
 * module (see the compile worker virtual module in `index.ts`), and binaryen,
 * which core's compiler imports. As its own entry, binaryen is the module a
 * later bare `binaryen` import from core resolves to (Vite matches the nested
 * entry by package). Otherwise a page that reaches core's compiler outside the
 * optimizer's scan (a linked core the app excludes) adds binaryen as a new
 * entry, which changes the compile worker's bundle and makes Vite reload the
 * page.
 */
export const COMPILE_WORKER_DEPS = [
  "@unworklet/core/compile-worker",
  "@unworklet/core/worklet-runtime",
  "@unworklet/core > binaryen",
] as const;

/** The core entry each dev worklet entry module imports (see `worklet-template.ts`). */
const WORKLET_ENTRY_DEP = "@unworklet/core/worklet";

/**
 * The dev-server `optimizeDeps` the plugin contributes.
 *
 * - The self-check define reaches optimized dependencies (`selfcheckOptimizerOptions`).
 * - The compile worker's core entries and the worklet entry's core import are
 *   optimized with the app's first scan: the worker is started, and the worklet
 *   entry added with `audioWorklet.addModule`, from URLs the scan cannot see,
 *   and discovering their imports only when they load makes Vite re-optimize
 *   and reload the page (issue #260). An entry the app excludes stays excluded.
 * - Binaryen, which the compile worker imports, evaluates with a top-level
 *   await. The esbuild optimizer (Vite 7) keeps the app's target but is told
 *   the browser supports that one feature: a target older than top-level await
 *   (chrome87, safari14, …) otherwise rejects it and the optimizer, and with it
 *   the dev server, fails. Vite 8 optimizes with Rolldown.
 */
export function devOptimizeDeps(
  viteVersion: string,
  appExclude: readonly string[] = [],
): NonNullable<UserConfig["optimizeDeps"]> {
  const optimizer = selfcheckOptimizerOptions(viteVersion);
  return {
    ...optimizer,
    ...("esbuildOptions" in optimizer
      ? {
          esbuildOptions: {
            ...optimizer.esbuildOptions,
            supported: { "top-level-await": true },
          },
        }
      : {}),
    include: [...COMPILE_WORKER_DEPS, WORKLET_ENTRY_DEP].filter((dep) => !appExclude.includes(dep)),
  };
}

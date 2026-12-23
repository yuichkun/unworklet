#!/usr/bin/env node
/**
 * `unworklet-tsc` — a `tsc`-compatible type checker that also understands the
 * `.uwk.ts` sugar. It is the vue-tsc pattern: `@volar/typescript`'s `runTsc`
 * driving the *same* Volar language plugin the editor uses
 * ({@link createUwkLanguagePlugin}), so a build agrees with the editor.
 *
 * Use it in place of `tsc` in a build script — `unworklet-tsc && vite build` — so
 * `.uwk.ts` is type-checked at build with no tsconfig `exclude`. Every `tsc` flag
 * passes through unchanged; `.ts` files are checked exactly as `tsc` would.
 *
 * On startup this also POPULATES `.unworklet/worklets.d.ts` with the real
 * per-processor `?worklet` witness for every `.uwk.ts` in the tsconfig (R5 gap 4
 * root fix): otherwise a cold checkout — `unworklet-tsc` first, `vite build`
 * second — would fall back to the wildcard `CompiledProcessor<unknown>` and
 * silently pass real payload / state / event type errors that a warm run
 * would catch.
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { WorkletNamespace } from "@unworklet/core";
import { runTsc } from "@volar/typescript/lib/quickstart/runTsc.js";
import ts from "typescript";

import { createUwkLanguagePlugin } from "./ide/languagePlugin.ts";
import { isUwkSource, loadUwkProcessor, NotAProcessorError } from "./materialize-lowered.ts";
import { seedUnworkletDir } from "./seed-unworklet-dir.ts";
import { moduleSpecifiers } from "./uwk-imports.ts";
import { witnessBlockSource, workletsDts } from "./worklet-dts.ts";

const argv = process.argv.slice(2);

/**
 * What this invocation is about, read with tsc's own parsers so every spelling
 * tsc accepts means the same thing here (`-P`, `--Project`, `-b`, …).
 *
 * `configs` are the tsconfigs tsc will check. Both the seed and the witness
 * belong next to each of them, not next to the cwd: the generated
 * `.unworklet/tsconfig.json` is reached by the consumer's
 * `"extends": "./.unworklet/tsconfig.json"`, which resolves relative to that
 * tsconfig, and a pre-pass over a different project than the one being checked
 * leaves the checked one on the wildcard witness with real payload / state
 * errors passing — the failure the pre-pass exists to prevent. In build mode
 * that is every project the references reach.
 *
 * `typeChecks` is false for an invocation that prints and exits without
 * checking a program (`--version`, `--help`, `--showConfig`, `-b --clean`, or
 * arguments tsc rejects). tsc exits 0 on those whatever the processors say, so
 * loading every processor first — and failing on one — would make a drop-in
 * `tsc` behave like nothing else in the ecosystem.
 */
function parseInvocation(cwd: string): { configs: string[]; typeChecks: boolean } {
  if (ts.isBuildCommand(argv)) {
    const { buildOptions, projects, errors } = ts.parseBuildCommand(argv.slice(1));
    return {
      configs: referenceClosure(projects.map((p) => configAt(path.resolve(cwd, p)))),
      typeChecks: errors.length === 0 && !buildOptions.clean && !buildOptions.help,
    };
  }
  const { options, errors } = ts.parseCommandLine(argv);
  const config =
    options.project === undefined
      ? ts.findConfigFile(cwd, ts.sys.fileExists.bind(ts.sys))
      : configAt(path.resolve(cwd, options.project));
  const checksNothing =
    options.version ||
    options.help ||
    options.all ||
    options.init ||
    options.showConfig ||
    options.listFilesOnly;
  return {
    configs: config === undefined ? [] : [config],
    typeChecks: errors.length === 0 && !checksNothing,
  };
}

/** A project argument names a tsconfig, or a directory meaning the
 * `tsconfig.json` inside it — matching tsc. */
function configAt(resolved: string): string | undefined {
  if (ts.sys.directoryExists(resolved)) {
    const inDir = path.join(resolved, "tsconfig.json");
    return ts.sys.fileExists(inDir) ? inDir : undefined;
  }
  return ts.sys.fileExists(resolved) ? resolved : undefined;
}

/**
 * The given build roots plus every project their `references` reach, as
 * `tsc -b` builds them. Read from the raw JSON on purpose: `references` are not
 * inherited through `extends`, and parsing the full config would trip over the
 * very `extends: "./.unworklet/tsconfig.json"` this run has yet to seed.
 */
function referenceClosure(roots: readonly (string | undefined)[]): string[] {
  const out: string[] = [];
  const queue = roots.filter((r) => r !== undefined);
  while (queue.length > 0) {
    const config = queue.shift()!;
    if (out.includes(config)) continue;
    out.push(config);
    const raw = ts.readConfigFile(config, ts.sys.readFile.bind(ts.sys));
    const refs: unknown = raw.config?.references;
    if (!Array.isArray(refs)) continue;
    for (const ref of refs) {
      if (typeof ref?.path !== "string") continue;
      const resolved = ts.resolveProjectReferencePath({
        path: path.resolve(path.dirname(config), ref.path),
      });
      if (ts.sys.fileExists(resolved)) queue.push(resolved);
    }
  }
  return out;
}

const invocation = parseInvocation(process.cwd());

// Materialize `.unworklet/tsconfig.json` (+ empty `worklets.d.ts`) before tsc
// reads any consumer tsconfig, so a cold checkout whose tsconfig
// `"extends": "./.unworklet/tsconfig.json"` does not fail TS5083 before the
// build ever runs. Idempotent — a subsequent `vite dev` / `vite build` re-seeds
// the same file and (in the plugin's case) fills in `worklets.d.ts`.
const seedDirs =
  invocation.configs.length === 0
    ? [process.cwd()]
    : invocation.configs.map((c) => path.dirname(c));
for (const dir of new Set(seedDirs)) seedUnworkletDir(dir);

/**
 * The blocks of an existing witness this run must not touch: everything it did
 * not look at.
 *
 * Two kinds qualify. The `.processor.ts` entries, which only `vite build` can
 * produce. And `.uwk.ts` entries for processors outside this tsconfig's file
 * set — a monorepo app importing `?worklet` from a sibling package has them, and
 * dropping those made the documented `vite build && unworklet-tsc --noEmit`
 * order strip what the build had just written.
 *
 * `mine` is the resolved source paths this run compiled. A block whose recorded
 * source is one of those is rewritten; one whose source no longer exists is
 * dropped (nothing will refresh it); anything else is left alone.
 *
 * Splitting the generated file textually is enough because it is generated:
 * `workletDts` writes each block starting at column 0 and closing with a `}` at
 * column 0, so a block boundary is unambiguous. A hand-edit would not survive,
 * which is correct for a file the toolchain owns and `.gitignore`s.
 */
function blocksThisPassDoesNotOwn(witness: string, mine: ReadonlySet<string>): string {
  return witness
    .split(/^(?=declare module )/m)
    .filter((block) => {
      if (block.trim() === "") return false;
      if (!/^declare module "[^"]*\.uwk\.ts\?worklet"/.test(block)) return true; // `.processor.ts`
      const source = witnessBlockSource(block);
      // No recorded source: written before blocks carried one, so it cannot be
      // attributed. Rewriting it is the safe half of the guess — a stale entry
      // types imports against a processor that may not exist, and this run is
      // about to write a correct one for everything it can see.
      if (source === undefined) return false;
      if (mine.has(source)) return false; // this run compiled it
      // Not this run's, and the file is gone: nothing will ever refresh it.
      return fs.existsSync(source);
    })
    .join("");
}

/**
 * The files the project imports AS processors — every `?worklet` specifier in
 * it, resolved to a path.
 *
 * Needed to tell two things apart that look identical from the loader's side: a
 * subgraph library pulled in only as another worklet's dependency (correct, and
 * not a processor), and the same file imported as `./voice.uwk.ts?worklet` by
 * application code (a mistake the wildcard witness would otherwise let through
 * as `CompiledProcessor<unknown>`, leaving the Vite loader to reject it later).
 *
 * The text check runs first so a project pays a parse only for files that
 * mention `?worklet` at all.
 */
function workletEntryPaths(fileNames: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const file of fileNames) {
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    if (!text.includes("?worklet")) continue;
    for (const spec of moduleSpecifiers(text)) {
      if (!spec.endsWith("?worklet")) continue;
      const target = spec.slice(0, -"?worklet".length);
      // Relative only. A bare specifier names a package, which cannot be a
      // processor source in this project.
      if (!target.startsWith("./") && !target.startsWith("../")) continue;
      out.add(path.resolve(path.dirname(file), target));
    }
  }
  return out;
}

/**
 * Compile every `.uwk.ts` the given tsconfig includes and rewrite the `.uwk.ts`
 * half of its `.unworklet/worklets.d.ts`. This is what turns a cold
 * `unworklet-tsc --noEmit` from "silently passes real type errors because
 * payloads fall back to `unknown`" into "sees the same per-processor shapes a
 * warm `vite build` would populate".
 *
 * This pass owns exactly the `.uwk.ts` entries, and rewrites them to the set it
 * could load — so deleting or renaming a processor removes its entry rather than
 * leaving a witness for a file that is gone (an ambient pattern matches the
 * specifier text, so nothing else would notice).
 *
 * A processor that cannot be loaded is REPORTED and fails the run. Not every such
 * failure is something tsc goes on to report: `noiseSource({ seed: 0.5 })`
 * satisfies TypeScript's `number` and throws when the graph is captured, so
 * swallowing it let the command exit 0 on a processor that cannot be compiled —
 * and left every consumer of it on the wildcard witness, which is the silent pass
 * this pre-pass exists to prevent. tsc still runs first, so its own diagnostics
 * (usually the more precise account) are not displaced by ours.
 *
 * The `.processor.ts` (explicit form) case is NOT covered: those are ordinary
 * Node-importable TS modules and populating their witness requires a runtime
 * loader (tsx / ts-node) we do not want to pull in. Consumers who mix
 * `.processor.ts` still get the (documented) build-then-typecheck order — which
 * is why those blocks are carried across rather than overwritten.
 */
async function populateWorkletsWitness(
  tsconfigPath: string,
  failures: Map<string, string>,
): Promise<void> {
  const raw = ts.readConfigFile(tsconfigPath, (p) => fs.readFileSync(p, "utf8"));
  if (raw.error !== undefined) return; // let tsc surface the tsconfig error itself
  const parsed = ts.parseJsonConfigFileContent(raw.config, ts.sys, path.dirname(tsconfigPath));
  const uwkFiles = parsed.fileNames.filter(isUwkSource);
  const workletEntries = workletEntryPaths(parsed.fileNames);

  const entries: { source: string; ns: WorkletNamespace }[] = [];
  for (const file of uwkFiles) {
    try {
      const processor = await loadUwkProcessor(file);
      entries.push({ source: file, ns: processor.worklet });
    } catch (err) {
      // A subgraph library is a `.uwk.ts` with exports and no `process()` — the
      // documented multi-file layout. The tsconfig includes it, so it reaches
      // here, and "not a processor" is the correct answer for it, not a failure:
      // it has no `?worklet` surface to witness.
      //
      // Unless something imports it as one. Then the same error means the app
      // asked for a processor and this file is not one, which is precisely what
      // must not pass a typecheck.
      if (err instanceof NotAProcessorError && !workletEntries.has(path.resolve(file))) continue;
      failures.set(file, err instanceof Error ? err.message : String(err));
    }
  }

  // Next to the tsconfig being checked — the same directory `seedUnworkletDir`
  // used — so `--project sub/tsconfig.json` writes `sub/.unworklet/`.
  const witnessDir = path.join(path.dirname(tsconfigPath), ".unworklet");
  fs.mkdirSync(witnessDir, { recursive: true });
  const witnessPath = path.join(witnessDir, "worklets.d.ts");
  const existing = fs.existsSync(witnessPath) ? fs.readFileSync(witnessPath, "utf8") : "";
  const mine = new Set(uwkFiles.map((f) => path.resolve(f)));
  const next = `${blocksThisPassDoesNotOwn(existing, mine)}${workletsDts(entries)}`;
  // Only on change: the dev-server watcher fires on mtime, and rewriting an
  // unchanged generated file is enough to start a rebuild loop.
  if (next !== existing) fs.writeFileSync(witnessPath, next);
}

// Nothing to witness for an invocation that checks nothing, and loading every
// processor to answer `--version` is how a broken one came to fail a version
// probe.
if (invocation.typeChecks) {
  const failures = new Map<string, string>();
  for (const config of invocation.configs) await populateWorkletsWitness(config, failures);
  if (failures.size > 0) {
    // Reported after tsc, so tsc's diagnostics come first: for a file that fails
    // to load BECAUSE of a type error, tsc's account is the precise one and ours
    // would only bury it. `runTsc` exits the process itself, and an `exit`
    // listener is the supported way to raise a zero from there.
    process.on("exit", (code) => {
      for (const [file, reason] of failures) {
        console.error(`\n${path.relative(process.cwd(), file)}: cannot be compiled.\n  ${reason}`);
      }
      console.error(
        `\n@unworklet/lang: ${failures.size} processor(s) could not be compiled, so their ` +
          `\`?worklet\` imports fall back to \`CompiledProcessor<unknown>\` and real payload / ` +
          `state / event errors in code that uses them go unreported. Failing the run rather ` +
          `than passing on a witness that is known to be incomplete.\n`,
      );
      if (code === 0) process.exitCode = 1;
    });
  }
}

const tscPath = createRequire(import.meta.url).resolve("typescript/lib/tsc");
// The shipped ambient (`audioInput` / `state` / `mul` / … as globals) sits next to
// this bin in `dist/`. A `.uwk.ts` writes no imports, so the lowered sugar needs it.
const ambient = fileURLToPath(new URL("./ambient.d.ts", import.meta.url));

/** `options` here is the very object `runTsc` builds the program from, so the
 * callback is the place to augment its root files — but `rootNames` is typed
 * `readonly`. Strip that to inject the ambient. */
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

runTsc(tscPath, [".uwk.ts"], (ts, options) => {
  // Inject the ambient into the program's root files — the CLI counterpart of the
  // editor plugin's host `getScriptFileNames` decoration.
  if (!options.rootNames.includes(ambient)) {
    (options as Mutable<typeof options>).rootNames = [...options.rootNames, ambient];
  }
  // The ambient declares the authoring globals (`Node` / `event` / `process`) that
  // intentionally shadow the same-named `lib.dom` / `@types/node` globals — a `.uwk.ts`
  // writes no imports, so they must be global. That overlap is an artifact of
  // injecting the ambient, not a mistake in the user's code, so it must not fail
  // the build: under `skipLibCheck: false` it otherwise surfaces as `Duplicate
  // identifier 'Node'` / `Cannot redeclare 'event'` pointing into `lib.dom.d.ts`.
  // Skipping `.d.ts` checks scopes this checker to its job — the sugar. Your
  // `.uwk.ts` / `.ts` are still fully checked; auditing `lib` / `@types` conflicts
  // is your own `tsc`'s job, which never injects this ambient and so never sees it.
  options.options.skipLibCheck = true;
  return { languagePlugins: [createUwkLanguagePlugin(ts)] };
});

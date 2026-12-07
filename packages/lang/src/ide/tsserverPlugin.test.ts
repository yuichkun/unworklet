/**
 * The real editor path, end to end. VS Code drives a `tsserver` process over its
 * JSON protocol; this test does the same — it spawns the actual `tsserver`, loads
 * the BUILT `@unworklet/lang/typescript-plugin` through a project's `tsconfig`
 * `plugins`, opens `.uwk.ts` files, and asserts the responses a real editor shows:
 * zero diagnostics on valid sugar, a real type error on a genuine mistake, hover
 * type, and member completion.
 *
 * This exercises the parts the in-process language-service tests cannot — tsserver
 * plugin RESOLUTION (which uses a legacy resolver that ignores `exports` and
 * `.cjs`, so the plugin must ship as `typescript-plugin/index.js` + a CommonJS
 * `package.json`) and what the plugin adds to the real project (the `.uwk.ts`
 * authoring names must reach no other file). Resolution broke the editor while
 * the in-process tests stayed green, which is why this lives here.
 */

import { spawn, type ChildProcessByStdio } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Readable, Writable } from "node:stream";

import { build } from "esbuild";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";

import { COLLIDING_HELPERS } from "../../test/generated-helpers.ts";

const LANG = path.resolve(import.meta.dirname, "../..");
const REPO = path.resolve(LANG, "../..");
const CORE = path.join(REPO, "packages/core");
const TS_DIR = path.join(LANG, "node_modules/typescript");
const TSSERVER = path.join(TS_DIR, "lib/tsserver.js");

const VALID = `const input = audioInput({ channels: 2 });
const out = audioOutput({ channels: 2 });
const gain = param.f32({ default: 1, min: 0, max: 4, automationRate: "a-rate" });
const keys = event.midi({ from: "main", name: "keys" });
process(() => {
  keys.onEvent("noteOn", () => {});
  forSample((i) => {
    const l = input.left[i] * gain[i];
    out.left[i] = l;
    out.right[i] = input.right[i] * gain[i];
  });
});`;

const BROKEN = `const out = audioOutput({ channels: 2 });
const gate = state.bool(false).named();
process(() => {
  forSample((i) => {
    out.left[i] = gate;
  });
});`;

// A `Node<T>` annotation on an L1 helper. Under a DOM lib (which a normal app
// tsconfig has), lib.dom's non-generic `interface Node` must NOT shadow the
// ambient's generic `Node<T>` — otherwise `Node<"f32">` is "Node is not generic".
const NODE_ANNOTATION = `function softclip(x: Node<"f32">): Node<"f32"> {
  return x;
}
const input = audioInput({ channels: 2 });
const out = audioOutput({ channels: 2 });
process(() => {
  forSample((i) => {
    out.left[i] = softclip(input.left[i]);
    out.right[i] = softclip(input.right[i]);
  });
});`;

// A subgraph-only LIBRARY module (no process()), for a processor to import.
const LIB_SUBGRAPH = `export const onepole = defineSubgraph((coef: Node<"f32">) => {
  const z1 = state.f32(0).named("z1");
  return { tick: (x: Node<"f32">) => z1 + (x - z1) * coef };
});`;

// A processor that imports the subgraph from a sibling `.uwk.ts` and instantiates
// it. The cross-file subgraph type must resolve: `onepole` is a `SubgraphDecl`, so
// `instantiate(onepole, ...)` and `lpf.tick(...)` type-check with no diagnostics.
const SUBGRAPH_CONSUMER = `import { onepole } from "./lib-subgraph.uwk.ts";
const input = audioInput({ channels: 1, name: "main" });
const out = audioOutput({ channels: 1, name: "main" });
const lpf = instantiate(onepole, f32(0.2), { name: "lpf" });
process(() => {
  forSample((i) => {
    out.ch(0)[i] = lpf.tick(input.ch(0)[i]);
  });
});`;

// A plain main-thread module: none of these names is declared or imported, so
// they must be errors exactly as plain `tsc` reports them.
const PLAIN_TS = `export function delaySamples(): number {
  return Math.round(ctx.sampleRate * 0.25);
}
export const louder = max(1, 2);`;

let dir: string;

/** A minimal tsserver protocol client: newline-delimited requests, Content-Length
 * framed responses; correlate by `request_seq`. */
class TsServer {
  private readonly proc: ChildProcessByStdio<Writable, Readable, null>;
  private seq = 0;
  private buf = "";
  private readonly waiters = new Map<number, (m: { body?: unknown }) => void>();

  constructor(cwd: string) {
    // TypeScript can live in a shared installation; resolve this consumer's plugin.
    this.proc = spawn("node", [TSSERVER, "--pluginProbeLocations", cwd], {
      cwd,
      stdio: ["pipe", "pipe", "ignore"],
    });
    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk: string) => {
      this.buf += chunk;
      for (;;) {
        const header = this.buf.match(/Content-Length: (\d+)\r\n\r\n/);
        if (!header) break;
        const start = header.index! + header[0].length;
        const end = start + Number(header[1]);
        if (this.buf.length < end) break;
        const body = this.buf.slice(start, end);
        this.buf = this.buf.slice(end);
        let msg: { type?: string; request_seq?: number; body?: unknown };
        try {
          msg = JSON.parse(body);
        } catch {
          continue;
        }
        if (msg.type === "response" && msg.request_seq !== undefined) {
          this.waiters.get(msg.request_seq)?.(msg);
          this.waiters.delete(msg.request_seq);
        }
      }
    });
  }

  request<T = unknown>(command: string, args: unknown): Promise<{ body?: T }> {
    const s = ++this.seq;
    const wait = new Promise<{ body?: T }>((res) => this.waiters.set(s, res as never));
    this.proc.stdin.write(
      `${JSON.stringify({ seq: s, type: "request", command, arguments: args })}\n`,
    );
    return wait;
  }

  notify(command: string, args: unknown): void {
    this.proc.stdin.write(
      `${JSON.stringify({ seq: ++this.seq, type: "request", command, arguments: args })}\n`,
    );
  }

  dispose(): void {
    this.proc.kill();
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** 1-based { line, offset } of the character at `index` in `text`. */
function at(text: string, index: number): { line: number; offset: number } {
  const before = text.slice(0, index);
  return { line: before.split("\n").length, offset: index - before.lastIndexOf("\n") };
}

beforeAll(async () => {
  // Build the plugin into its shipped on-disk shape (the legacy-resolvable
  // `typescript-plugin/index.js` + CommonJS marker), so tsserver can load it.
  mkdirSync(path.join(LANG, "typescript-plugin"), { recursive: true });
  await build({
    entryPoints: [path.join(LANG, "src/typescript-plugin.ts")],
    outfile: path.join(LANG, "typescript-plugin/index.js"),
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node18",
    external: ["typescript"],
    footer: { js: "module.exports = module.exports.default;" },
    logLevel: "silent",
  });
  writeFileSync(
    path.join(LANG, "typescript-plugin/package.json"),
    `${JSON.stringify({ type: "commonjs" })}\n`,
  );

  // A throwaway consumer project: node_modules symlinks to the real packages and a
  // tsconfig that registers ONLY the plugin (no `files`): `plugins` is the entire setup.
  dir = mkdtempSync(path.join(tmpdir(), "uwk-tsserver-"));
  mkdirSync(path.join(dir, "node_modules/@unworklet"), { recursive: true });
  symlinkSync(LANG, path.join(dir, "node_modules/@unworklet/lang"));
  symlinkSync(CORE, path.join(dir, "node_modules/@unworklet/core"));
  writeFileSync(
    path.join(dir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        module: "nodenext",
        moduleResolution: "nodenext",
        customConditions: ["development"],
        allowImportingTsExtensions: true,
        lib: ["es2023", "dom"],
        types: ["node"],
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        plugins: [{ name: "@unworklet/lang/typescript-plugin" }],
      },
      include: ["."],
    }),
  );
  writeFileSync(path.join(dir, "valid.uwk.ts"), VALID);
  writeFileSync(path.join(dir, "broken.uwk.ts"), BROKEN);
  writeFileSync(path.join(dir, "node-annotation.uwk.ts"), NODE_ANNOTATION);
  writeFileSync(path.join(dir, "lib-subgraph.uwk.ts"), LIB_SUBGRAPH);
  writeFileSync(path.join(dir, "subgraph-consumer.uwk.ts"), SUBGRAPH_CONSUMER);
  writeFileSync(path.join(dir, "colliding-helpers.uwk.ts"), COLLIDING_HELPERS);
  writeFileSync(path.join(dir, "plain.ts"), PLAIN_TS);
});

afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

type Diag = { text: string };

test("a real tsserver accepts generated helper collisions through the built plugin", async () => {
  const server = new TsServer(dir);
  try {
    const file = path.join(dir, "colliding-helpers.uwk.ts");
    server.notify("open", { file, fileContent: COLLIDING_HELPERS, scriptKindName: "TS" });
    let diags: Diag[] = [{ text: "pending" }];
    for (let i = 0; i < 20 && diags.length > 0; i++) {
      await sleep(500);
      const response = await server.request<Diag[]>("semanticDiagnosticsSync", { file });
      diags = response.body ?? [];
    }
    expect(diags).toEqual([]);
  } finally {
    server.dispose();
  }
});

test("a processor .uwk.ts imports a subgraph from a sibling .uwk.ts with no diagnostics (cross-file)", async () => {
  const server = new TsServer(dir);
  try {
    const consumerPath = path.join(dir, "subgraph-consumer.uwk.ts");
    server.notify("open", {
      file: consumerPath,
      fileContent: SUBGRAPH_CONSUMER,
      scriptKindName: "TS",
    });
    // Poll until the plugin attaches (raw sugar errors clear). If the cross-file
    // subgraph type failed to resolve, a diagnostic on `instantiate(onepole, ...)`
    // would persist and the assertion below would fail.
    let diags: Diag[] = [{ text: "pending" }];
    for (let i = 0; i < 20 && diags.length > 0; i++) {
      await sleep(500);
      const r = await server.request<Diag[]>("semanticDiagnosticsSync", { file: consumerPath });
      diags = r.body ?? [];
    }
    expect(diags).toEqual([]);
  } finally {
    server.dispose();
  }
});

test("a real tsserver loads the plugin and type-checks .uwk.ts sugar end to end", async () => {
  const server = new TsServer(dir);
  try {
    const validPath = path.join(dir, "valid.uwk.ts");
    const brokenPath = path.join(dir, "broken.uwk.ts");
    server.notify("open", { file: validPath, fileContent: VALID, scriptKindName: "TS" });

    // Wait for the project to load and the plugin to attach. Poll the valid file:
    // before the plugin is live, the raw sugar reports errors; once live, none.
    let validDiags: Diag[] = [{ text: "pending" }];
    for (let i = 0; i < 20 && validDiags.length > 0; i++) {
      await sleep(500);
      const r = await server.request<Diag[]>("semanticDiagnosticsSync", { file: validPath });
      validDiags = r.body ?? [];
    }
    expect(validDiags).toEqual([]); // valid sugar — no @ts-nocheck, no errors

    // Hover on `l` (a sugar-multiplied binding) reports the desugared Node type.
    const lPos = at(VALID, VALID.indexOf("const l =") + "const ".length);
    const qi = await server.request<{ displayString?: string }>("quickinfo", {
      file: validPath,
      line: lPos.line,
      offset: lPos.offset,
    });
    expect(qi.body?.displayString).toContain('Node<"f32">');

    // Completion after `input.` offers the stereo channel-view members.
    const cPos = at(VALID, VALID.indexOf("input.left") + "input.".length);
    const comp = await server.request<{ entries: { name: string }[] }>("completionInfo", {
      file: validPath,
      line: cPos.line,
      offset: cPos.offset,
    });
    const names = (comp.body?.entries ?? []).map((e) => e.name);
    expect(names).toEqual(expect.arrayContaining(["left", "right", "ch"]));

    // A genuine type error (bool Node written to an f32 output) surfaces, mapped
    // back onto the author's `.uwk.ts`. Poll until the diagnostic lands — under a
    // busy machine the first computation can arrive after a single sleep, so a
    // one-shot check is flaky; match the resilient polling the valid file uses.
    server.notify("open", { file: brokenPath, fileContent: BROKEN, scriptKindName: "TS" });
    const hasMismatch = (texts: string[]): boolean =>
      texts.some((t) => t.includes('Node<"bool">') && t.includes('Node<"f32">'));
    let brokenTexts: string[] = [];
    for (let i = 0; i < 20 && !hasMismatch(brokenTexts); i++) {
      await sleep(500);
      const broken = await server.request<Diag[]>("semanticDiagnosticsSync", { file: brokenPath });
      brokenTexts = (broken.body ?? []).map((d) => d.text);
    }
    expect(hasMismatch(brokenTexts)).toBe(true);
  } finally {
    server.dispose();
  }
});

test("a Node<T> annotation type-checks under a DOM lib (lib.dom Node must not shadow the ambient)", async () => {
  const server = new TsServer(dir);
  try {
    const file = path.join(dir, "node-annotation.uwk.ts");
    server.notify("open", { file, fileContent: NODE_ANNOTATION, scriptKindName: "TS" });
    let diags: Diag[] = [{ text: "pending" }];
    for (let i = 0; i < 20 && diags.length > 0; i++) {
      await sleep(500);
      const r = await server.request<Diag[]>("semanticDiagnosticsSync", { file });
      diags = r.body ?? [];
    }
    expect(diags).toEqual([]); // `Node<"f32">` is generic — no "Node is not generic"
  } finally {
    server.dispose();
  }
});

test("a plain .ts file next to .uwk.ts files does not see their authoring names", async () => {
  const server = new TsServer(dir);
  try {
    const uwk = path.join(dir, "valid.uwk.ts");
    const file = path.join(dir, "plain.ts");
    server.notify("open", { file: uwk, fileContent: VALID, scriptKindName: "TS" });
    server.notify("open", { file, fileContent: PLAIN_TS, scriptKindName: "TS" });
    // Wait for the plugin to attach (the .uwk.ts sugar errors clear) so the
    // plain file is checked in the project the plugin has decorated.
    let uwkDiags: Diag[] = [{ text: "pending" }];
    for (let i = 0; i < 20 && uwkDiags.length > 0; i++) {
      await sleep(500);
      const r = await server.request<Diag[]>("semanticDiagnosticsSync", { file: uwk });
      uwkDiags = r.body ?? [];
    }
    expect(uwkDiags).toEqual([]);
    const r = await server.request<Diag[]>("semanticDiagnosticsSync", { file });
    expect((r.body ?? []).map((d) => d.text)).toEqual([
      "Cannot find name 'ctx'.",
      "Cannot find name 'max'.",
    ]);
  } finally {
    server.dispose();
  }
});

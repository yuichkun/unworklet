/**
 * Observation probe for the type-directed lowering foundation: does the in-memory
 * `TypeChecker` actually resolve a `.uwk.ts`'s DSP values vs build-time numbers?
 * The whole operator-dispatch approach rests on this, so we verify it directly —
 * not by trusting that the program "should" work, but by reading the types back.
 */

import { expect, test } from "vite-plus/test";
import ts from "typescript";

import { buildProgram, fileUrlDirectory } from "./program.ts";

const SAMPLE = `
const SAMPLE_RATE = 48000;
const DELAY = Math.round(SAMPLE_RATE * 0.3);
const input = audioInput({ channels: 2, name: "main" });
const gain = state.f32(0.5).named("gain");
process(() => {
  forSample((i) => {
    const dsp = input.left.at(i);
    const blk = SAMPLE_RATE * 0.3;
    const g = gain;
    const lc = i;
  });
});
`;

function typeOfDecl(name: string, source: string): string {
  const { checker, sourceFile } = buildProgram(source);
  let result: string | undefined;
  const visit = (n: ts.Node): void => {
    if (
      ts.isVariableDeclaration(n) &&
      ts.isIdentifier(n.name) &&
      n.name.text === name &&
      n.initializer !== undefined
    ) {
      result = checker.typeToString(checker.getTypeAtLocation(n.initializer));
    }
    ts.forEachChild(n, visit);
  };
  visit(sourceFile);
  if (result === undefined) throw new Error(`decl '${name}' not found`);
  return result;
}

test('an audio-input sample reads as Node<"f32">', () => {
  // input.left.at(i) — the canonical DSP value the operator pass must lower around.
  expect(typeOfDecl("dsp", SAMPLE)).toBe('Node<"f32">');
});

test("a build-time `number * number` stays a plain number (NOT a DSP value)", () => {
  // SAMPLE_RATE * 0.3 — the crux: a const-fold must NOT be lowered to mul(...).
  expect(typeOfDecl("blk", SAMPLE)).toBe("number");
});

test('a bare state reference reads as State<"f32">', () => {
  // gain — the bare-state pass must recognise this to insert .read().
  expect(typeOfDecl("g", SAMPLE)).toBe('State<"f32">');
});

test('the forSample counter reads as Node<"i32">', () => {
  expect(typeOfDecl("lc", SAMPLE)).toBe('Node<"i32">');
});

test.each([
  ["file:///home/user/a%20b%23c/dist/index.mjs", "/home/user/a b#c/dist"],
  ["file:///C:/Users/a%20b/dist/index.mjs", "C:/Users/a b/dist"],
  ["file://server/share/a%20b/dist/index.mjs", "//server/share/a b/dist"],
])("resolves the module directory from %s without Node builtins", (url, directory) => {
  expect(fileUrlDirectory(url)).toBe(directory);
});

test.each([
  ["a POSIX path", "/proj/src/synth.uwk.ts", "/proj/src"],
  ["a forward-slash Windows path", "C:/proj/src/synth.uwk.ts", "C:/proj/src"],
  [
    "a backslash Windows path (what `path.resolve` returns there)",
    "C:\\proj\\src\\synth.uwk.ts",
    "C:/proj/src",
  ],
])("buildProgram places the input next to %s", (_label, sourcePath, dir) => {
  const { sourceFile } = buildProgram(SAMPLE, { sourcePath });
  expect(sourceFile.fileName).toBe(`${dir}/__uwk_input__.ts`);
});
